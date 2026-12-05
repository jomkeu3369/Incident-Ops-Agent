FROM golang:1.26 AS build
RUN go install go.k6.io/xk6/cmd/xk6@v1.5.1
RUN CGO_ENABLED=0 xk6 build v2.0.0 --with github.com/phymbert/xk6-sse@v0.2.0 --output /k6

FROM alpine:3.23
COPY --from=build /k6 /usr/local/bin/k6
ENTRYPOINT ["k6"]
