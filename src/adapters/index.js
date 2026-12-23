import { CopilotAdapter } from './copilotAdapter.js';
import { GoogleAdapter } from './googleaiAdapter.js';
import { MetaAdapter } from './metaaiAdapter.js';
import { EchoAdapter } from './echoAdapter.js';

/** One instance per provider id. Ids must match `provider` in config.json endpoints. */
export function createAdapters() {
  return {
    copilot: new CopilotAdapter(),
    googleai: new GoogleAdapter(),
    metaai: new MetaAdapter(),
    echo: new EchoAdapter(),
  };
}
