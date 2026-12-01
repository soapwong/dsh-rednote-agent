import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

describe('DSH Client Bundle (dist/client.js)', () => {
  it('loads through window.__ModuleLoader__ and registers the rednote-agent settings section', () => {
    const clientBundlePath = path.resolve(process.cwd(), 'dist', 'client.js');
    assert.ok(fs.existsSync(clientBundlePath), 'dist/client.js must exist after build');
    const code = fs.readFileSync(clientBundlePath, 'utf8');

    let loadedDef: { id: string; factory: (req: (id: string) => unknown) => Record<string, unknown> } | null = null;
    const sandbox = {
      window: {
        __ModuleLoader__: {
          load(def: { id: string; factory: (req: (id: string) => unknown) => Record<string, unknown> }) {
            loadedDef = def;
          },
        },
      },
      globalThis: {},
      console,
    };
    vm.runInNewContext(code, sandbox, { filename: 'dist/client.js' });

    assert.ok(loadedDef, 'window.__ModuleLoader__.load must be called');
    const def = loadedDef as { id: string; factory: (req: (id: string) => unknown) => Record<string, unknown> };
    assert.equal(def.id, 'dsh-rednote-agent');

    const mockRequire = (id: string) => {
      if (id === 'react') {
        return {
          createElement: (...args: unknown[]) => ({ args }),
          useState: (init: unknown) => [typeof init === 'function' ? (init as () => unknown)() : init, () => {}],
          useEffect: () => {},
          useRef: (init: unknown) => ({ current: init }),
        };
      }
      if (id === '@deepseek-ai/dsh-client-ui-primitives') {
        return { Button: 'button', Input: 'input' };
      }
      throw new Error(`Unexpected external require: ${id}`);
    };

    const mod = def.factory(mockRequire);
    assert.equal(mod.name, 'rednote-agent-settings');
    assert.deepEqual(Array.from(mod.inject as string[]), ['slots', 'connection']);
    assert.equal(typeof mod.apply, 'function');

    const registeredSlots: Array<{ meta: Record<string, unknown>; component: unknown }> = [];
    const mockCtx = {
      connection: { rpc: { call: async () => ({ ok: true }) } },
      slots: {
        inject(slotName: string, fn: () => void) {
          assert.equal(slotName, 'settings.section');
          fn();
        },
        register(meta: Record<string, unknown>, component: unknown) {
          registeredSlots.push({ meta, component });
          return () => {};
        },
      },
    };

    (mod.apply as (ctx: unknown) => void)(mockCtx);
    assert.equal(registeredSlots.length, 1);
    assert.equal(registeredSlots[0]?.meta.id, 'rednote-agent');
    assert.equal((registeredSlots[0]?.meta.label as () => string)(), '小红书工作台');
  });
});
