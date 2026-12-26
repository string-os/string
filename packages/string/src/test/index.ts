/**
 * String — Integration Tests
 * Tests Browser, Session, Commands, Renderer end-to-end.
 *
 * ESM imports execute top-level awaits sequentially.
 */
import './navigation.test.js';
import './actions.test.js';
import './cli-response.test.js';
import './action-field-file.test.js';
import './topics-shell.test.js';
import './editing.test.js';
import './env-store.test.js';
import './packages.test.js';
import './cli-args.test.js';
import './references.test.js';
import './client.test.js';
import './agent-config.test.js';
import './port-resolver.test.js';
import './agent-cli.test.js';
import './daemon-version-warning.test.js';
import './agents-provisioning.test.js';
import './agent-registry-store.test.js';
import './capability.test.js';
import './capability-issuance.test.js';
import './describe.test.js';
import './request-guard.test.js';
import './log-privacy.test.js';
import './events.test.js';
import './event-stream-reaper.test.js';
import './fs.test.js';
import './recovery.test.js';
import './string-root.test.js';
import './misc.test.js';
import './messenger-codex.test.js';
import './messenger-cc.test.js';
import './messenger-bridge.test.js';
import './messenger-event-store-inbox.test.js';
import './messenger-bridge-bin.test.js';
import './messenger-bridge-send.test.js';
import { printSummary } from './runner.js';
printSummary();
