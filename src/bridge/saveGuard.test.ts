// Saving a file that an agent has locked asks the user first.
import { afterEach, describe, expect, it } from 'vitest';
import { services, useApp } from '../app/store';
import { memoryBatch } from '../core/batch/testing';
import { memoryFileJobs } from '../core/fileJobs/testing';
import { answerDiskChange, confirmSaveOver, registerDiskDialog, usePendingDiskChange } from './saveGuard';

afterEach(() => {
  services.fileJobs = null;
});

describe('confirmSaveOver', () => {
  it('names the agent that locked the file and does what the user says', async () => {
    const id = useApp.getState().activeDocId;
    const jobs = memoryFileJobs(memoryBatch({}), () => services);
    services.fileJobs = jobs;
    const unregister = registerDiskDialog();
    expect(await confirmSaveOver(id, 'C:/art/chair.lowpo')).toBe('overwrite');
    await jobs.locks.take(['C:/art/chair.lowpo'], 'roofs', undefined, 30);
    const choice = confirmSaveOver(id, 'C:\\art\\chair.lowpo');
    await expect.poll(() => usePendingDiskChange.getState().agent).toBe('roofs');
    answerDiskChange('cancel');
    expect(await choice).toBe('cancel');
    expect(usePendingDiskChange.getState()).toEqual({ name: null, agent: null, answer: null });
    unregister();
  });
});
