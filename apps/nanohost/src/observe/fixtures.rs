//! Test-only fixture forwarding for `observe` private production helpers (15:05Z SUP-ANSWER).

pub(crate) fn provider_for_endpoint(
    endpoint: &str,
) -> Result<opentelemetry_sdk::trace::SdkTracerProvider, opentelemetry_otlp::ExporterBuildError> {
    super::telemetry::provider_for_endpoint(endpoint)
}
