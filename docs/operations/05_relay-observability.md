# Relay observability

T3C Code builds run with T3 Connect disabled. The Relay source keeps its health endpoint and
operational error messages for local debugging. Worker observability and Alchemy telemetry are
disabled. The stack has no Axiom resources, mobile source-map buckets, or scheduled database
metrics collection.

The compatibility route for mobile telemetry discards reports. Use the local startup crash log
to diagnose mobile startup failures.
