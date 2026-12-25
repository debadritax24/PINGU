import type { CircuitState, ProviderConfig, ProviderHealthStatus, SimulationMode } from '../types.ts';

interface BreakerRecord {
  state: CircuitState;
  consecutiveFailures: number;
  openedAtMs: number | null;
  outcomes: boolean[]; // true = success, false = failure
  simulationMode: SimulationMode;
}

export interface CircuitBreakerOptions {
  failureThresholdCount?: number;
  errorRateThreshold?: number;
  windowSize?: number;
  cooldownMs?: number;
}

export class ProviderCircuitBreaker {
  private readonly records = new Map<string, BreakerRecord>();
  private readonly failureThresholdCount: number;
  private readonly errorRateThreshold: number;
  private readonly windowSize: number;
  private readonly cooldownMs: number;

  constructor(options: CircuitBreakerOptions = {}) {
    this.failureThresholdCount = options.failureThresholdCount ?? 5;
    this.errorRateThreshold = options.errorRateThreshold ?? 0.6;
    this.windowSize = options.windowSize ?? 10;
    this.cooldownMs = options.cooldownMs ?? 30_000;
  }

  private getOrCreate(providerConfigId: string): BreakerRecord {
    let rec = this.records.get(providerConfigId);
    if (!rec) {
      rec = {
        state: 'CLOSED',
        consecutiveFailures: 0,
        openedAtMs: null,
        outcomes: [],
        simulationMode: 'NORMAL',
      };
      this.records.set(providerConfigId, rec);
    }
    return rec;
  }

  public isOpen(providerConfigId: string, nowMs: number = Date.now()): boolean {
    const rec = this.getOrCreate(providerConfigId);
    if (rec.simulationMode === 'PROVIDER_OUTAGE') {
      return true;
    }
    if (rec.state === 'OPEN') {
      if (rec.openedAtMs !== null && nowMs - rec.openedAtMs >= this.cooldownMs) {
        rec.state = 'HALF_OPEN';
        return false;
      }
      return true;
    }
    return false;
  }

  public recordSuccess(providerConfigId: string): void {
    const rec = this.getOrCreate(providerConfigId);
    rec.consecutiveFailures = 0;
    rec.state = 'CLOSED';
    rec.openedAtMs = null;
    rec.outcomes.push(true);
    if (rec.outcomes.length > this.windowSize) {
      rec.outcomes.shift();
    }
  }

  public recordFailure(providerConfigId: string, isInfraFailure: boolean, nowMs: number = Date.now()): void {
    // Only infrastructure/transient/provider failures should trip the provider circuit breaker,
    // never recipient mistakes like invalid email/phone.
    if (!isInfraFailure) return;

    const rec = this.getOrCreate(providerConfigId);
    rec.consecutiveFailures += 1;
    rec.outcomes.push(false);
    if (rec.outcomes.length > this.windowSize) {
      rec.outcomes.shift();
    }

    const failuresInWindow = rec.outcomes.filter((ok) => !ok).length;
    const errorRate = rec.outcomes.length > 0 ? failuresInWindow / rec.outcomes.length : 0;

    if (
      rec.state === 'HALF_OPEN' ||
      rec.consecutiveFailures >= this.failureThresholdCount ||
      (rec.outcomes.length >= this.windowSize && errorRate >= this.errorRateThreshold)
    ) {
      rec.state = 'OPEN';
      rec.openedAtMs = nowMs;
    }
  }

  public setSimulationMode(providerConfigId: string, mode: SimulationMode): void {
    const rec = this.getOrCreate(providerConfigId);
    rec.simulationMode = mode;
    if (mode === 'NORMAL') {
      rec.state = 'CLOSED';
      rec.consecutiveFailures = 0;
      rec.openedAtMs = null;
      rec.outcomes = [];
    } else if (mode === 'PROVIDER_OUTAGE') {
      rec.state = 'OPEN';
      rec.openedAtMs = Date.now();
    }
  }

  public getSimulationMode(providerConfigId: string): SimulationMode {
    return this.getOrCreate(providerConfigId).simulationMode;
  }

  public getHealthStatuses(providers: ProviderConfig[], nowMs: number = Date.now()): ProviderHealthStatus[] {
    return providers.map((p) => {
      const rec = this.getOrCreate(p.id);
      // Evaluate half-open transition on read
      this.isOpen(p.id, nowMs);

      const failures = rec.outcomes.filter((ok) => !ok).length;
      const errorRate = rec.outcomes.length > 0 ? Number((failures / rec.outcomes.length).toFixed(2)) : 0;

      return {
        provider_config_id: p.id,
        provider_name: p.provider_name,
        channel: p.channel,
        circuit_state: rec.simulationMode === 'PROVIDER_OUTAGE' ? 'OPEN' : rec.state,
        simulation_mode: rec.simulationMode,
        consecutive_failures: rec.consecutiveFailures,
        recent_error_rate: errorRate,
        recent_sample_count: rec.outcomes.length,
        opened_until:
          rec.state === 'OPEN' && rec.openedAtMs !== null
            ? new Date(rec.openedAtMs + this.cooldownMs).toISOString()
            : null,
      };
    });
  }
}
