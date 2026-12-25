import { defineConfig } from 'tsup';

const entries = {
    index: 'src/app/startup/index.ts',
    'gateway-main': 'src/app/gateway/entry.ts',
    'agent-main': 'src/app/agent/entry.ts',
    'operator-main': 'src/app/operator/entry.ts',
    'cert-manager-main': 'src/app/cert-manager/main.ts',
    'migrate-scheduler-owner': 'src/app/maintenance/migrate-scheduler-owner.ts',
    'migrate-required-settings-blocks':
      'src/app/maintenance/migrate-required-settings-blocks.ts',
    'migrate-intake-policy-owner':
      'src/app/maintenance/migrate-intake-policy-owner.ts',
    'migrate-system-owner-fleet': 'src/app/maintenance/migrate-system-owner-fleet.ts',
    'system-owner-fleet-snapshot': 'src/app/maintenance/system-owner-fleet-snapshot.ts',
    'owner-upgrade-readiness-probe': 'src/app/maintenance/owner-upgrade-readiness-probe.ts',
    'resolve-model-usage-ledger-schema':
      'src/app/maintenance/resolve-model-usage-ledger-schema.ts',
    'migrate-journal-message-addressing': 'src/app/maintenance/migrate-journal-message-addressing.ts',
    'session-integrity-repair': 'src/app/maintenance/session-integrity-repair.ts',
    'turn-record-recovery-worker':
      'src/persistence/sessions/turn-record-recovery-worker.ts',
    'turn-tombstone-authority-worker':
      'src/persistence/sessions/turn-tombstone-authority-worker.ts',
    'verify-shell-sandbox-runtime':
      'src/app/maintenance/verify-shell-sandbox-runtime.ts',
    'preflight-startup-owner-files': 'scripts/preflight-startup-owner-files.ts',
    'preflight-owner-file-modes': 'scripts/preflight-owner-file-modes.ts',
    'provision-injection-model': 'scripts/provision-injection-model.ts',
} as const;

export default defineConfig({
  entry: entries,
  format: ['esm'],
  target: 'node24',
  tsconfig: './tsconfig.tsup.json',
  dts: process.env.PSFN_RUNTIME_BUILD === '1'
    ? false
    : {
        entry: Object.fromEntries(
          Object.entries(entries).filter(([name]) => (
            name !== 'turn-record-recovery-worker'
            && name !== 'turn-tombstone-authority-worker'
          )),
        ),
      },
  sourcemap: true,
  clean: true,
  outDir: 'dist',
});
