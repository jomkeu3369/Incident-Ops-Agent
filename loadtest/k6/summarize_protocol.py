"""Join k6 AG-UI timings and server spans, with a disjoint latency breakdown."""

import argparse
from collections import defaultdict
import csv
import gzip
import json
from pathlib import Path
from urllib.parse import parse_qsl

from summarize import percentile


KINDS = ("jdbc", "mcp", "a2a", "spring_rest", "supervisor_other")


def k6_samples(path):
    with gzip.open(path, "rt", encoding="utf-8", newline="") as file:
        for row in csv.DictReader(file):
            yield row["metric_name"], int(row["timestamp"]), float(row["metric_value"]), dict(parse_qsl(row["extra_tags"]))


def summarize_sse(results, work, run):
    rows = []
    for path in sorted(results.glob(f"sse-{run}-*.json")):
        _, route, level = path.stem.rsplit("-", 2)
        metrics = json.loads(path.read_text(encoding="utf-8"))["metrics"]
        changes = []
        for name, stamp, value, tags in k6_samples(work / f"{path.stem}.csv.gz"):
            if name in ("sse_opened", "sse_closed"):
                changes.append((stamp, int(value) if name == "sse_opened" else -int(value), tags["kind"]))
        live = defaultdict(int)
        peaks = defaultdict(int)
        for _, change, kind in sorted(changes):
            for key in (kind, "all"):
                live[key] += change
                peaks[key] = max(peaks[key], live[key])
        assert all(count >= 0 for count in live.values())
        assert sum(live[kind] for kind in ("run", "restore")) == live["all"]
        for kind in ("run", "restore"):
            def values(metric):
                return metrics[f"{metric}{{kind:{kind}}}"]

            completed = values("agui_runs_completed")
            drops = values("agui_drop_rate")
            failures = values("agui_failure_rate")
            latency = values("agui_completed_latency")
            ttft = values("agui_ttft")
            snapshots = values("agui_snapshot_latency")
            assert completed["count"] == failures["fails"] == latency["count"], (path.name, kind)
            rows.append({
                "route": route, "target_vus": int(level), "kind": kind, "peak_open_all": peaks["all"],
                "peak_open_kind": peaks[kind], "unclosed_at_test_end": live[kind],
                "completed": completed["count"], "runs_per_second": round(completed["rate"], 3),
                "without_terminal": drops["passes"], "failed": failures["passes"],
                "restore_mismatch": metrics["agui_restore_mismatch"]["passes"] if kind == "restore" else "",
                **{f"{label}_p{p}_ms": round(series[f"p({p})"], 3)
                   for label, series in (("ttft", ttft), ("snapshot", snapshots), ("terminal", latency))
                   for p in (50, 95, 99)},
                "worker_progress_p99_ms": round(metrics["agui_first_worker_progress"]["p(99)"], 3) if kind == "run" else "",
            })
    return sorted(rows, key=lambda row: (row["route"], row["target_vus"], row["kind"]))


def spans_by_trace(work, run):
    traces = defaultdict(list)
    for path in sorted(work.glob(f"{run}-protocol-python-*.jsonl")):
        with path.open(encoding="utf-8") as file:
            for line in file:
                span = json.loads(line)
                traces[span["trace_id"]].append(span)
    with (work / f"{run}-protocol-jdbc.jsonl").open(encoding="utf-8") as file:
        for line in file:
            for resource in json.loads(line)["resourceSpans"]:
                for scope in resource["scopeSpans"]:
                    instrument = scope["scope"]["name"]
                    for span in scope["spans"]:
                        if instrument.startswith("io.opentelemetry.jdbc"):
                            name = "jdbc"
                        elif instrument.startswith("io.opentelemetry.tomcat"):
                            name = {"POST /mcp/message": "spring.mcp_post", "GET /sse": "spring.mcp_sse"}.get(span["name"])
                            if name is None:
                                continue
                        else:
                            continue
                        traces[span["traceId"]].append({
                            "span_id": span["spanId"], "parent_id": span.get("parentSpanId"),
                            "name": name, "service": "spring-backend",
                            "start_ns": int(span["startTimeUnixNano"]), "end_ns": int(span["endTimeUnixNano"]),
                        })
    return traces


def group(name):
    if name.startswith("mcp."):
        return "mcp"
    if name.startswith("a2a.send_"):
        return "a2a"
    return {"jdbc": "jdbc", "spring.rest": "spring_rest"}.get(name)


def breakdown(spans):
    roots = [span for span in spans if span["name"] == "agui.server"]
    assert len(roots) == 1, "Expected one AG-UI server span"
    root = roots[0]
    turn_start, turn_end = root["start_ns"], root["end_ns"]
    points = [(turn_start, "supervisor_other", 1), (turn_end, "supervisor_other", -1)]
    by_name = defaultdict(list)
    for span in spans:
        start = max(turn_start, span["start_ns"])
        end = min(turn_end, span["end_ns"])
        if end <= start:
            continue
        name = f"a2a.worker.{span['service']}" if span["name"] == "a2a.worker" else span["name"]
        by_name[name].append((end - start) / 1e6)
        segment = group(name)
        if segment:
            points.extend([(start, segment, 1), (end, segment, -1)])

    required = ("a2a.send_streaming_message", "a2a.send_message", "a2a.worker.log_agent", "a2a.worker.remediation_agent",
                "mcp.searchCorpusIndex", "jdbc", "agui.first_body", "spring.rest")
    missing = [name for name in required if not by_name.get(name)]
    assert not missing, f"Missing stages in trace {root['trace_id']}: {missing}"
    active = defaultdict(int)
    disjoint = defaultdict(int)
    inclusive = defaultdict(int)
    previous = turn_start
    for stamp, label, change in sorted(points):
        duration = stamp - previous
        if duration:
            live = [kind for kind in KINDS if active[kind]]
            for kind in live:
                inclusive[kind] += duration
            disjoint[live[0]] += duration
        active[label] += change
        previous = stamp
    assert sum(disjoint.values()) == turn_end - turn_start
    return by_name, {kind: disjoint[kind] / 1e6 for kind in KINDS}, {
        kind: inclusive[kind] / 1e6 for kind in KINDS if kind != "supervisor_other"
    }


def summarize_traces(results, work, run):
    traces = spans_by_trace(work, run)
    joined, rows = [], []
    for path in sorted(results.glob(f"protocol-{run}-*.json")):
        level = int(path.stem.rsplit("-", 1)[1])
        clients = defaultdict(dict)
        for name, _, value, tags in k6_samples(work / f"{path.stem}.csv.gz"):
            if name in ("trace_client_ms", "trace_ttft_ms"):
                clients[tags["trace"]][name] = value
        metrics = json.loads(path.read_text(encoding="utf-8"))["metrics"]
        assert len(clients) == metrics["trace_client_ms"]["count"] == metrics["checks"]["passes"]

        groups = defaultdict(list)
        for trace_id, client in clients.items():
            by_name, disjoint, inclusive = breakdown(traces[trace_id])
            joined.append({
                "vus": level, "trace_id": trace_id, "client_ms": client["trace_client_ms"],
                "client_ttft_ms": client["trace_ttft_ms"], "server_ms": by_name["agui.server"][0],
                **{f"exclusive_{name}_ms": round(value, 6) for name, value in disjoint.items()},
                **{f"inclusive_{name}_ms": round(value, 6) for name, value in inclusive.items()},
                "a2a_log_calls": len(by_name["a2a.send_streaming_message"]), "a2a_remediation_calls": len(by_name["a2a.send_message"]),
                "mcp_calls": sum(len(samples) for name, samples in by_name.items() if name.startswith("mcp.")),
                "mcp_search_calls": len(by_name["mcp.searchCorpusIndex"]), "mcp_pull_calls": len(by_name["mcp.pullCorpusChunk"]),
                "mcp_sse_opens": len(by_name["spring.mcp_sse"]), "mcp_posts": len(by_name["spring.mcp_post"]),
                "jdbc_calls": len(by_name["jdbc"]),
            })
            for name, value in client.items():
                groups["client", name].append(value)
            for name, value in disjoint.items():
                groups["exclusive_per_run", name].append(value)
            for name, value in inclusive.items():
                groups["inclusive_per_run", name].append(value)
            for name, samples in by_name.items():
                if samples:
                    groups["per_span", name].extend(samples)

        server_total = sum(groups["per_span", "agui.server"])
        for (kind, name), values in sorted(groups.items()):
            rows.append({
                "vus": level, "basis": kind, "stage": name, "samples": len(values),
                **{f"p{p}_ms": round(percentile(values, p / 100), 3) for p in (50, 95, 99)},
                "share_pct": round(100 * sum(values) / server_total, 2) if kind == "exclusive_per_run" else "",
            })
    return joined, rows


def write(path, rows):
    with path.open("w", encoding="utf-8", newline="") as file:
        writer = csv.DictWriter(file, fieldnames=list(rows[0]), lineterminator="\n")
        writer.writeheader()
        writer.writerows(rows)


def compare_sse(before, after):
    baseline = {(row["route"], row["target_vus"], row["kind"]): row for row in before}
    assert baseline.keys() == {(row["route"], row["target_vus"], row["kind"]) for row in after}
    rows = []
    for result in after:
        key = result["route"], result["target_vus"], result["kind"]
        row = dict(zip(("route", "vus", "kind"), key))
        for label, measurements in (("before", baseline[key]), ("after", result)):
            attempted = measurements["completed"] + measurements["failed"]
            row.update({f"{label}_{field}": measurements[field] for field in (
                "peak_open_all", "completed", "runs_per_second", "without_terminal", "ttft_p99_ms", "terminal_p99_ms",
            )})
            row[f"{label}_attempted"] = attempted
            row[f"{label}_missing_pct"] = round(100 * measurements["without_terminal"] / attempted, 3)
        rows.append(row)
    return rows


def draw_reuse(rows, output):
    import matplotlib.pyplot as plt

    completed = [row for row in rows if row["route"] == "caddy" and row["kind"] == "run"]
    levels = [row["vus"] for row in completed]
    fig, axes = plt.subplots(1, 2, figsize=(11, 4.2), layout="constrained")
    for axis, field, ylabel in zip(axes, ("terminal_p99_ms", "missing_pct"), ("Completion p99 (ms)", "Missing terminal event (%)")):
        for name, label in (("before", "Per tool"), ("after", "Per investigation")):
            axis.plot(levels, [row[f"{name}_{field}"] for row in completed], marker="o", label=label)
        axis.set(xlabel="Concurrent virtual users", xticks=levels, ylabel=ylabel, ylim=(0, None))
        axis.grid(alpha=.25)
    axes[0].legend()
    fig.suptitle("MCP session reuse on AG-UI through Caddy")
    fig.savefig(output, dpi=240)
    plt.close(fig)


def draw(rows, trace_rows, output):
    import matplotlib.pyplot as plt

    fig, axes = plt.subplots(1, 2, figsize=(12, 5), layout="constrained")
    caddy = [row for row in rows if row["kind"] == "run" and row["route"] == "caddy"]
    axes[0].plot([row["target_vus"] for row in caddy], [row["terminal_p99_ms"] for row in caddy], marker="o", label="Terminal event")
    axes[0].plot([row["target_vus"] for row in caddy], [row["ttft_p99_ms"] for row in caddy], marker="o", label="First SSE event")
    for row in caddy:
        miss = row["without_terminal"]
        if miss:
            fraction = miss / (row["completed"] + row["failed"])
            last = row is caddy[-1]
            axes[0].annotate(f"{fraction:.0%} missing terminal", (row["target_vus"], row["terminal_p99_ms"]),
                             xytext=(-4, -28) if last else (5, -13), textcoords="offset points",
                             ha="right" if last else "left", va="top", fontsize=8)
    axes[0].set(xlabel="Concurrent virtual users", ylabel="p99 latency (ms)", yscale="log", title="AG-UI through Caddy",
                xticks=[row["target_vus"] for row in caddy])
    axes[0].legend()
    levels = sorted({row["vus"] for row in trace_rows})
    bottoms = [0.0] * len(levels)
    stage_labels = {"jdbc": "MySQL via JDBC", "mcp": "MCP", "a2a": "A2A", "spring_rest": "Spring REST", "supervisor_other": "Supervisor and gaps"}
    for kind in KINDS:
        shares = [next(row["share_pct"] for row in trace_rows
                       if row["vus"] == level and row["basis"] == "exclusive_per_run" and row["stage"] == kind) for level in levels]
        axes[1].bar([str(level) for level in levels], shares, bottom=bottoms, label=stage_labels[kind])
        bottoms = [bottom + share for bottom, share in zip(bottoms, shares)]
    axes[1].set(xlabel="Concurrent virtual users", ylabel="Share of server wall time (%)", title="Time in the AG-UI request", ylim=(0, 100))
    axes[1].legend(loc="center left", bbox_to_anchor=(1, .5))
    fig.savefig(output, dpi=240)
    plt.close(fig)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("run", help="Run ID passed to run-ag-ui.ps1")
    parser.add_argument("--results", type=Path, default=Path("docs/eval/results/k6"))
    parser.add_argument("--work", type=Path, default=Path("loadtest/k6/work"))
    parser.add_argument("--chart", type=Path)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--compare-sse-to", help="Compare the SSE results for this earlier run ID")
    modes.add_argument("--trace-only", action="store_true", help="Export the selected protocol trace without changing the original reports")
    options = parser.parse_args()
    if options.compare_sse_to:
        baseline = summarize_sse(options.results, options.work, options.compare_sse_to)
        current = summarize_sse(options.results, options.work, options.run)
        comparison = compare_sse(baseline, current)
        write(options.results / "ag-ui-sse-reuse-comparison.csv", comparison)
        draw_reuse(comparison, options.chart or Path("docs/eval/charts/phase8-mcp-reuse.png"))
        raise SystemExit(0)
    joined_rows, trace_rows = summarize_traces(options.results, options.work, options.run)
    if options.trace_only:
        write(options.results / f"protocol-{options.run}-per-run.csv", joined_rows)
        write(options.results / f"protocol-{options.run}-breakdown.csv", trace_rows)
        raise SystemExit(0)
    sse_rows = summarize_sse(options.results, options.work, options.run)
    write(options.results / "ag-ui-sse-comparison.csv", sse_rows)
    write(options.results / "protocol-per-run.csv", joined_rows)
    write(options.results / "protocol-breakdown.csv", trace_rows)
    draw(sse_rows, trace_rows, options.chart or Path("docs/eval/charts/phase8-ag-ui-protocol.png"))
