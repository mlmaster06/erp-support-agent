import { trace, SpanStatusCode, type Attributes } from '@opentelemetry/api';
import { BasicTracerProvider, ConsoleSpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { config } from '../config';

/**
 * Basic OpenTelemetry: spans around the agent run, each LLM call and each MCP tool call.
 * Spans print to the console when OTEL_CONSOLE=true; otherwise the provider is registered with no
 * exporter (cheap no-op), so instrumentation stays in place.
 * TODO(v2): OTLP exporter → Jaeger/Honeycomb; record token usage as span attributes.
 */
const g = globalThis as unknown as { __erpSupportAgentOtel?: boolean };
if (!g.__erpSupportAgentOtel) {
  g.__erpSupportAgentOtel = true;
  const provider = new BasicTracerProvider({
    spanProcessors: config.otelConsole ? [new SimpleSpanProcessor(new ConsoleSpanExporter())] : [],
  });
  trace.setGlobalTracerProvider(provider);
}

export const tracer = trace.getTracer('erp-support-agent');

export async function withSpan<T>(name: string, attrs: Attributes, fn: () => Promise<T>): Promise<T> {
  return tracer.startActiveSpan(name, { attributes: attrs }, async (span) => {
    try {
      return await fn();
    } catch (e) {
      span.recordException(e as Error);
      span.setStatus({ code: SpanStatusCode.ERROR, message: e instanceof Error ? e.message : String(e) });
      throw e;
    } finally {
      span.end();
    }
  });
}
