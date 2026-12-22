'use strict';

// Only the owner of a job may release it. IPC events describe one source, not the batch.
class Workflow {
  job = null;
  scan = null;

  begin(kind) {
    if (this.job) return null;
    return this.job = { kind, cancelled: false, partial: false, scanErrors: 0 };
  }

  scanStarted() {
    if (!this.scan) this.scan = Promise.withResolvers();
  }

  scanEnded() {
    this.scan?.resolve();
    this.scan = null;
  }

  cancel() {
    const job = this.job;
    if (!job || job.cancelled || !['backup', 'oneshot', 'scan', 'rebuild', 'duplicates'].includes(job.kind)) return false;
    job.cancelled = true;
    job.stopWaiting?.();
    return true;
  }

  async run(sources, start, report, failed) {
    const job = this.job;
    for (const source of sources) {
      while (this.scan && !job.cancelled) {
        const stop = Promise.withResolvers();
        job.stopWaiting = stop.resolve;
        await Promise.race([this.scan.promise, stop.promise]);
        job.stopWaiting = null;
      }
      if (job.cancelled) break;
      job.downloadTotal = 0;
      job.scanErrors = 0;
      try {
        const { summary } = await start(source);
        report(summary);
        if (summary.interrupted) {
          job.cancelled = true;
          break;
        }
      } catch (error) {
        job.partial = true;
        failed(error);
      }
    }
  }

  static progress(s, downloadTotal) {
    const done = (s.copied || 0) + (s.skipped || 0) + (s.failed || 0);
    const downloaded = (s.downloaded || 0) + (s.downloadFailed || 0);
    return {
      copy: { ...s, done },
      download: { done: downloaded, total: s.downloadTotal ?? (downloadTotal || downloaded), failed: s.downloadFailed || 0 },
    };
  }

  static keepPlan(groups, selection) {
    const plan = [];
    const protectedIds = new Set(selection.values());
    for (const [groupId, keepId] of selection) {
      const group = groups.find(g => g.groupId === Number(groupId));
      if (!group?.assets.some(a => a.id === keepId)) return null;
      const deleteIds = group.assets.map(a => a.id).filter(id => id !== keepId);
      if (!deleteIds.length || deleteIds.some(id => protectedIds.has(id))) return null;
      plan.push({ keepId, deleteIds });
    }
    return plan;
  }
}
