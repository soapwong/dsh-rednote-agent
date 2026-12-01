import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureRuntimeDirectories, resolveRuntimePaths } from '../src/config/paths.js';
import { SettingsStore, validateTimeWindow } from '../src/config/settings-store.js';
import { isWithinScheduleWindows, UsageLedger } from '../src/config/usage-ledger.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('SettingsStore & FeatureSwitches', () => {
  it('persists updates and enforces granular feature switches', () => {
    const tmp = makeTempDir('rednote-settings-');
    try {
      const paths = resolveRuntimePaths(tmp);
      ensureRuntimeDirectories(paths);
      const store = new SettingsStore(paths.settingsFile);

      // Default safety posture: autoPatrol and assistFillComment start OFF
      const initial = store.get();
      assert.equal(initial.switches.browserControl, true);
      assert.equal(initial.switches.autoPatrol, false);
      assert.equal(initial.switches.assistFillComment, false);

      assert.throws(() => store.assertFeatureEnabled('autoPatrol', '自动巡检'), /已关闭/);

      const updated = store.update({
        switches: { autoPatrol: true, draftStudio: false },
        scope: {
          sources: ['search', 'creators'],
          keywords: ['AI工作流', '独立开发', 'AI工作流'],
          excludeKeywords: ['广告'],
          minLikes: 50,
          noteTypes: 'image',
        },
        schedule: {
          windows: ['09:00-12:00', '22:00-01:30'],
          dailyMaxNotes: 15,
          dailyMaxRequests: null,
        },
      });

      assert.deepEqual(updated.scope.keywords, ['AI工作流', '独立开发']);
      assert.equal(updated.scope.minLikes, 50);
      assert.equal(updated.schedule.dailyMaxRequests, null);

      // Master draftStudio switch OFF must block all draft sub-features
      assert.throws(() => store.assertFeatureEnabled('draftComment', '评论草稿'), /草稿工坊/);

      // Reload from disk verifies persistence
      const reloaded = new SettingsStore(paths.settingsFile).get();
      assert.equal(reloaded.switches.autoPatrol, true);
      assert.equal(reloaded.switches.draftStudio, false);
      assert.deepEqual(reloaded.schedule.windows, ['09:00-12:00', '22:00-01:30']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('rejects malformed time windows', () => {
    assert.equal(validateTimeWindow('00:00-24:00'), '00:00-24:00');
    assert.equal(validateTimeWindow('23:00-01:30'), '23:00-01:30');
    assert.throws(() => validateTimeWindow('25:00-26:00'));
    assert.throws(() => validateTimeWindow('10:00-10:00'));
    assert.throws(() => validateTimeWindow('morning'));
  });
});

describe('UsageLedger & Schedule Windows', () => {
  it('evaluates normal, cross-midnight, and weekend windows in Asia/Shanghai', () => {
    // 2026-12-01 is Tuesday; 15:30 UTC = 23:30 Asia/Shanghai
    const lateNight = new Date('2026-12-01T15:30:00Z');
    assert.equal(
      isWithinScheduleWindows({ windows: ['09:00-22:00'], weekendAllDay: false }, lateNight).allowed,
      false,
    );
    assert.equal(
      isWithinScheduleWindows({ windows: ['22:00-02:00'], weekendAllDay: false }, lateNight).allowed,
      true,
    );

    // 2026-12-05 is Saturday; 00:15 UTC = 08:15 Asia/Shanghai
    const saturdayMorning = new Date('2026-12-05T00:15:00Z');
    assert.equal(
      isWithinScheduleWindows({ windows: ['20:00-22:00'], weekendAllDay: true }, saturdayMorning).allowed,
      true,
    );
  });

  it('tracks observed notes, active time, model tokens, and enforces quotas', () => {
    const tmp = makeTempDir('rednote-ledger-');
    try {
      const paths = resolveRuntimePaths(tmp);
      ensureRuntimeDirectories(paths);
      const ledger = new UsageLedger(paths.ledgerFile);
      const now = new Date('2026-12-01T04:00:00Z'); // 12:00 Shanghai

      ledger.recordObservedNote(now);
      ledger.recordObservedNote(now);
      ledger.recordActiveSeconds(125, now);
      ledger.recordModelUsage('deepseek/deepseek-vl', { inputTokens: 300, outputTokens: 120 }, now);

      const snap = ledger.today(now);
      assert.equal(snap.observedNotes, 2);
      assert.equal(snap.activeSeconds, 125);
      assert.equal(snap.modelRequests, 1);
      assert.equal(snap.totalTokens, 420);

      const hitNoteCap = ledger.checkQuota({ dailyMaxNotes: 2, dailyMaxMinutes: 10, dailyMaxRequests: 10 }, now);
      assert.equal(hitNoteCap.ok, false);

      const unlimited = ledger.checkQuota({ dailyMaxNotes: null, dailyMaxMinutes: null, dailyMaxRequests: null }, now);
      assert.equal(unlimited.ok, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
