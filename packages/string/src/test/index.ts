/**
 * String — Integration Tests
 * Tests Browser, Session, Commands, Renderer end-to-end.
 *
 * One file after the other: static imports would run their top-level awaits side by side, and a
 * blocking call in one file would then upset the timers of another.
 */
import './isolate.js'; // first
import { printSummary } from './runner.js';
await import('./navigation.test.js');
await import('./actions.test.js');
await import('./cli-response.test.js');
await import('./action-field-file.test.js');
await import('./topics-shell.test.js');
await import('./editing.test.js');
await import('./env-store.test.js');
await import('./packages.test.js');
await import('./cli-args.test.js');
await import('./references.test.js');
await import('./client.test.js');
await import('./agent-config.test.js');
await import('./port-resolver.test.js');
await import('./agent-cli.test.js');
await import('./daemon-version-warning.test.js');
await import('./agents-provisioning.test.js');
await import('./agent-registry-store.test.js');
await import('./capability.test.js');
await import('./capability-issuance.test.js');
await import('./describe.test.js');
await import('./request-guard.test.js');
await import('./log-privacy.test.js');
await import('./events.test.js');
await import('./event-stream-reaper.test.js');
await import('./fs.test.js');
await import('./recovery.test.js');
await import('./string-root.test.js');
await import('./misc.test.js');
await import('./messenger-codex.test.js');
await import('./messenger-cc.test.js');
await import('./messenger-bridge.test.js');
await import('./messenger-event-store-inbox.test.js');
await import('./messenger-bridge-bin.test.js');
await import('./messenger-bridge-send.test.js');
printSummary();
