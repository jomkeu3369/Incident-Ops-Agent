"""Build the Phase 8 comparison and one-second series from k6 JSON and CSV exports."""

import argparse
from collections import Counter, defaultdict
import csv
import gzip
import json
from pathlib import Path
from urllib.parse import parse_qsl


def percentile(samples, fraction):
    samples = sorted(samples)
    index = (len(samples) - 1) * fraction
    left = int(index)
    return samples[left] + (samples[min(left + 1, len(samples) - 1)] - samples[left]) * (index - left)


def summarize(export, label, scenario, concurrency, buckets):
    counts = Counter()
    busy_ms = Counter()
    samples = defaultdict(list)
    by_second = defaultdict(list)
    first_second = None
    with gzip.open(export, "rt", encoding="utf-8", newline="") as file:
        for row in csv.DictReader(file):
            metric = row["metric_name"]
            if metric not in {"reads_ok", "write_replies", "read_latency", "write_latency", "burst_elapsed_ms"}:
                continue
            tags = dict(parse_qsl(row["extra_tags"]))
            operation = tags.get("op", "all")
            value = float(row["metric_value"])
            if metric == "burst_elapsed_ms":
                busy_ms[operation] += value
            elif metric == "reads_ok" or metric == "write_replies":
                counts[operation if metric == "reads_ok" else (row["status"] or tags["status"])] += int(value)
            else:
                second = int(row["timestamp"])
                if first_second is None:
                    first_second = second
                samples[operation].append(value)
                by_second[second, operation, row["status"] or tags.get("status", "")].append(value)

    for (second, operation, status), values in sorted(by_second.items()):
        buckets.writerow([label, scenario, concurrency, second - first_second, operation, status,
                          len(values), round(percentile(values, .99), 3)])
    return counts, busy_ms, samples


def build_tables(results, work, runs):
    comparison = []
    with (results / "timeseries.csv").open("w", encoding="utf-8", newline="") as output:
        buckets = csv.writer(output, lineterminator="\n")
        buckets.writerow(["run", "scenario", "concurrency", "second", "operation", "status", "samples", "p99_ms"])
        for run in runs:
            exports = sorted(results.glob(f"{run}-*.json"))
            if not exports:
                raise ValueError(f"No k6 summaries for {run}")
            for export in exports:
                _, scenario, concurrency = export.stem.rsplit("-", 2)
                metrics = json.loads(export.read_text(encoding="utf-8"))["metrics"]
                counts, busy_ms, samples = summarize(work / f"{export.stem}.csv.gz", run, scenario, int(concurrency), buckets)
                latency = metrics[f"{scenario}_latency"]
                assert sum(map(len, samples.values())) == latency["count"], f"Latency samples differ in {export.name}"
                if scenario == "read":
                    expected = metrics["reads_ok"]["count"]
                    assert counts.total() == expected, f"Read counts differ in {export.name}"
                    duration_s = expected / metrics["reads_ok"]["rate"]
                    rates = {operation: counts[operation] / duration_s for operation in samples}
                    rates["all"] = expected / duration_s
                else:
                    assert counts.total() == metrics["write_replies"]["count"], f"Write counts differ in {export.name}"
                    rates = {operation: len(values) * 1000 / busy_ms[operation] for operation, values in samples.items()}
                    rates["all"] = counts.total() * 1000 / busy_ms.total()
                for operation in sorted(rates):
                    trend = latency if operation == "all" else metrics[f"{scenario}_latency{{op:{operation}}}"]
                    comparison.append({
                        "run": run, "scenario": scenario, "concurrency": int(concurrency), "operation": operation,
                        "samples": trend["count"], "ops_per_sec": round(rates[operation], 2),
                        **{f"p{p}_ms": round(trend[f"p({p})"], 3) for p in (50, 95, 99)},
                        "failed_checks": metrics["checks"]["fails"],
                        "http_fail_pct": round(100 * metrics["http_req_failed"]["value"], 4),
                        "write_200": counts["200"] if scenario == "write" else "",
                        "write_409": counts["409"] if scenario == "write" else "",
                        "write_5xx": metrics["write_5xx"]["count"] if scenario == "write" else "",
                    })
    with (results / "comparison.csv").open("w", encoding="utf-8", newline="") as output:
        writer = csv.DictWriter(output, fieldnames=list(comparison[0]), lineterminator="\n")
        writer.writeheader()
        writer.writerows(comparison)
    return comparison


def draw_charts(rows, output_dir):
    import matplotlib.pyplot as plt
    import pandas as pd
    import seaborn as sns

    sns.set_theme(style="whitegrid", context="talk")
    output_dir.mkdir(parents=True, exist_ok=True)
    reads = [row for row in rows if row["scenario"] == "read" and row["operation"] == "all"]
    writes = [row for row in rows if row["scenario"] == "write" and row["operation"] != "all"]
    for row in reads + writes:
        row["variant"] = row["run"].split("-", 1)[0].title()
    order = ["Before", "After"]
    palette = {"Before": "#a04c2a", "After": "#16636b"}
    for scenario, subset, filename, title in [
        ("read", reads, "phase8-read-load-curve.png", "REST and MCP mixed reads"),
        ("write", writes, "phase8-approval-tuning.png", "Approval ledger contention"),
    ]:
        fig, axes = plt.subplots(1, 2, figsize=(12, 4.7), layout="constrained")
        table = pd.DataFrame(subset)
        for ax, metric, label in zip(axes, ("ops_per_sec", "p99_ms"), ("Operations per second", "p99 latency (ms)")):
            if scenario == "read":
                sns.lineplot(data=table, x="concurrency", y=metric, hue="variant", hue_order=order,
                             palette=palette, marker="o", errorbar=None, ax=ax, legend=ax is axes[0])
                ax.set(xlabel="Concurrent virtual users", xticks=sorted({row["concurrency"] for row in subset}))
            else:
                sns.barplot(data=table, x="operation", y=metric, hue="variant", hue_order=order,
                            palette=palette, errorbar=None, ax=ax, legend=ax is axes[0])
                ax.set(xlabel="", xticks=[0, 1], xticklabels=["Approve", "Complete"])
            ax.set(ylabel=label, ylim=(0, None))
        axes[0].legend(title=None)
        fig.suptitle(title)
        fig.savefig(output_dir / filename, dpi=300)
        plt.close(fig)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("runs", nargs="+", help="Run labels, for example before-v1 after-v1")
    parser.add_argument("--results", type=Path, default=Path("docs/eval/results/k6"))
    parser.add_argument("--work", type=Path, default=Path("loadtest/k6/work"))
    parser.add_argument("--charts", type=Path, default=Path("docs/eval/charts"))
    args = parser.parse_args()
    draw_charts(build_tables(args.results, args.work, args.runs), args.charts)
