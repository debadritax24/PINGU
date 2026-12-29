import { validateChannelProviderConfig } from '../adapters/providerConfig.ts';
import type { PinguDatabase } from '../db/database.ts';
import type {
  CircuitState,
  ProviderConfig,
  ProviderHealthRecord,
  ProviderHealthStatus,
  SimulationMode,
} from '../shared/types.ts';

export interface CircuitBreakerOptions {
  db?: PinguDatabase;
  failureThresholdCount?: number;
  errorRateThreshold?: number;
  windowSize?: number;
  cooldownMs?: number;
}

export class ProviderCircuitBreaker {
  private readonly db?: PinguDatabase;
  private readonly records = new Map<string, ProviderHealthRecord>();
  private readonly halfOpenProbeInFlight = new Set<string>();
  private readonly failureThresholdCount: number;
  private readonly errorRateThreshold: number;
  private readonly windowSize: number;
  private readonly cooldownMs: number;

  constructor(options: CircuitBreakerOptions = {}) {
    this.db = options.db;
    this.failureThresholdCount = options.failureThresholdCount ?? 5;
    this.errorRateThreshold = options.errorRateThreshold ?? 0.6;
    this.windowSize = options.windowSize ?? 10;
    this.cooldownMs = options.cooldownMs ?? 30_000;
  }

  private getOrCreate(providerConfigId: string): ProviderHealthRecord {
    let rec = this.records.get(providerConfigId);
    if (rec) return rec;

    if (this.db) {
      const persisted = this.db.getProviderHealth(providerConfigId);
      if (persisted) {
        this.records.set(providerConfigId, persisted);
        return persisted;
      }
    }

    rec = {
      provider_config_id: providerConfigId,
      circuit_state: 'CLOSED',
      simulation_mode: 'NORMAL',
      consecutive_failures: 0,
      outcomes: [],
      opened_at: null,
      last_success_at: null,
      last_error_at: null,
      updated_at: new Date().toISOString(),
    };
    this.records.set(providerConfigId, rec);
    return rec;
  }

  private persist(rec: ProviderHealthRecord): void {
    rec.updated_at = new Date().toISOString();
    if (this.db) {
      this.db.upsertProviderHealth(rec);
    }
  }

  public isOpen(providerConfigId: string, nowMs: number = Date.now()): boolean {
    const rec = this.getOrCreate(providerConfigId);
    if (rec.simulation_mode === 'PROVIDER_OUTAGE') {
      return true;
    }
    if (rec.circuit_state === 'OPEN') {
      const openedAtMs = rec.opened_at ? new Date(rec.opened_at).getTime() : null;
      if (openedAtMs !== null && nowMs - openedAtMs >= this.cooldownMs) {
        rec.circuit_state = 'HALF_OPEN';
        this.persist(rec);
        return this.halfOpenProbeInFlight.has(providerConfigId);
      }
      return true;
    }
    if (rec.circuit_state === 'HALF_OPEN') {
      return this.halfOpenProbeInFlight.has(providerConfigId);
    }
    return false;
  }

  /**
   * Acquires dispatch permission for a provider. When HALF_OPEN, allows only a single
   * in-flight probe request until recordSuccess/recordFailure/releaseProbe is called.
   */
  public tryAcquireDispatch(providerConfigId: string, nowMs: number = Date.now()): boolean {
    const rec = this.getOrCreate(providerConfigId);
    if (rec.simulation_mode === 'PROVIDER_OUTAGE') {
      return false;
    }
    if (rec.circuit_state === 'OPEN') {
      const openedAtMs = rec.opened_at ? new Date(rec.opened_at).getTime() : null;
      if (openedAtMs !== null && nowMs - openedAtMs >= this.cooldownMs) {
        rec.circuit_state = 'HALF_OPEN';
        this.halfOpenProbeInFlight.add(providerConfigId);
        this.persist(rec);
        return true;
      }
      return false;
    }
    if (rec.circuit_state === 'HALF_OPEN') {
      if (this.halfOpenProbeInFlight.has(providerConfigId)) {
        return false;
      }
      this.halfOpenProbeInFlight.add(providerConfigId);
      return true;
    }
    return true;
  }

  public releaseProbe(providerConfigId: string): void {
    this.halfOpenProbeInFlight.delete(providerConfigId);
  }

  public recordSuccess(providerConfigId: string, nowMs: number = Date.now()): void {
    this.halfOpenProbeInFlight.delete(providerConfigId);
    const rec = this.getOrCreate(providerConfigId);
    rec.consecutive_failures = 0;
    rec.circuit_state = 'CLOSED';
    rec.opened_at = null;
    rec.last_success_at = new Date(nowMs).toISOString();
    rec.outcomes.push(true);
    if (rec.outcomes.length > this.windowSize) {
      rec.outcomes.shift();
    }
    this.persist(rec);
  }

  public recordFailure(
    providerConfigId: string,
    isInfraFailure: boolean,
    nowMs: number = Date.now()
  ): void {
    this.halfOpenProbeInFlight.delete(providerConfigId);
    if (!isInfraFailure) return;

    const rec = this.getOrCreate(providerConfigId);
    rec.consecutive_failures += 1;
    rec.last_error_at = new Date(nowMs).toISOString();
    rec.outcomes.push(false);
    if (rec.outcomes.length > this.windowSize) {
      rec.outcomes.shift();
    }

    const failuresInWindow = rec.outcomes.filter((ok) => !ok).length;
    const errorRate = rec.outcomes.length > 0 ? failuresInWindow / rec.outcomes.length : 0;

    if (
      rec.circuit_state === 'HALF_OPEN' ||
      rec.consecutive_failures >= this.failureThresholdCount ||
      (rec.outcomes.length >= this.windowSize && errorRate >= this.errorRateThreshold)
    ) {
      rec.circuit_state = 'OPEN';
      rec.opened_at = new Date(nowMs).toISOString();
    }
    this.persist(rec);
  }

  public setSimulationMode(providerConfigId: string, mode: SimulationMode): void {
    this.halfOpenProbeInFlight.delete(providerConfigId);
    const rec = this.getOrCreate(providerConfigId);
    rec.simulation_mode = mode;
    if (mode === 'NORMAL') {
      rec.circuit_state = 'CLOSED';
      rec.consecutive_failures = 0;
      rec.opened_at = null;
      rec.outcomes = [];
    } else if (mode === 'PROVIDER_OUTAGE') {
      rec.circuit_state = 'OPEN';
      rec.opened_at = new Date().toISOString();
    }
    this.persist(rec);
  }

  public getSimulationMode(providerConfigId: string): SimulationMode {
    return this.getOrCreate(providerConfigId).simulation_mode;
  }

  public getHealthStatuses(
    providers: ProviderConfig[],
    nowMs: number = Date.now()
  ): ProviderHealthStatus[] {
    return providers.map((p) => {
      const rec = this.getOrCreate(p.id);

      const failures = rec.outcomes.filter((ok) => !ok).length;
      const errorRate =
        rec.outcomes.length > 0 ? Number((failures / rec.outcomes.length).toFixed(2)) : 0;
      const openedAtMs = rec.opened_at ? new Date(rec.opened_at).getTime() : null;
      const cfgStatus = validateChannelProviderConfig(p.channel);

      let effectiveState: CircuitState = rec.circuit_state;
      let openedUntil: string | null = null;

      if (rec.simulation_mode === 'PROVIDER_OUTAGE') {
        effectiveState = 'OPEN';
        openedUntil = null;
      } else if (rec.circuit_state === 'OPEN' && openedAtMs !== null) {
        if (nowMs - openedAtMs >= this.cooldownMs) {
          effectiveState = 'HALF_OPEN';
          openedUntil = null;
        } else {
          effectiveState = 'OPEN';
          openedUntil = new Date(openedAtMs + this.cooldownMs).toISOString();
        }
      }

      return {
        provider_config_id: p.id,
        provider_name: p.provider_name,
        channel: p.channel,
        provider_mode: cfgStatus.mode,
        configured: cfgStatus.valid || Boolean(p.has_tenant_credentials),
        has_tenant_credentials: Boolean(p.has_tenant_credentials),
        circuit_state: effectiveState,
        simulation_mode: rec.simulation_mode,
        consecutive_failures: rec.consecutive_failures,
        recent_error_rate: errorRate,
        recent_sample_count: rec.outcomes.length,
        opened_until: openedUntil,
        last_success_at: rec.last_success_at,
        last_error_at: rec.last_error_at,
      };
    });
  }
}
