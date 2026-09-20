// Synthetic review fixture, not production infrastructure.
export class Scheduler {
  #jobs = new Map();
  #receipts = new Map();
  #revision = 0;

  snapshot() {
    return { revision: this.#revision, jobs: structuredClone([...this.#jobs.values()]) };
  }

  #owned(jobs, tenant, id) {
    const job = jobs.get(id);
    if (!job || job.tenant !== tenant) throw Error('Job not owned by tenant');
    return job;
  }

  #validate(jobs) {
    const done = new Set(), active = new Set();
    const visit = job => {
      if (active.has(job.id)) throw Error('Dependency cycle');
      if (done.has(job.id)) return;
      active.add(job.id);
      for (const id of job.deps) {
        const parent = jobs.get(id);
        if (!parent || parent.tenant !== job.tenant) throw Error('Invalid dependency');
        visit(parent);
      }
      active.delete(job.id);
      done.add(job.id);
    };
    for (const job of jobs.values()) visit(job);
  }

  edit(tenant, requestId, expectedRevision, commands) {
    const cached = this.#receipts.get(requestId);
    if (cached) return structuredClone(cached);
    if (expectedRevision !== this.#revision) throw Error('Revision conflict');
    const draft = new Map(this.#jobs);
    const changed = [];
    for (const command of commands) {
      if (command.type === 'add') {
        if (draft.has(command.id)) throw Error('Duplicate job');
        if (!Number.isInteger(command.maxAttempts) || command.maxAttempts < 1) throw Error('Invalid attempt limit');
        draft.set(command.id, { id: command.id, tenant, deps: [...command.deps],
          state: 'queued', attempts: 0, maxAttempts: command.maxAttempts, lease: null });
      } else if (command.type === 'cancel') {
        const job = this.#owned(draft, tenant, command.id);
        if (!['queued', 'running'].includes(job.state)) throw Error('Job cannot be cancelled');
        job.state = 'cancelled';
        job.lease = null;
      } else if (command.type === 'dependencies') {
        const job = this.#owned(draft, tenant, command.id);
        if (job.state !== 'queued') throw Error('Only queued dependencies are editable');
        job.deps = [...command.deps];
      } else {
        throw Error('Unknown command');
      }
      changed.push(command.id);
    }
    this.#validate(draft);
    this.#jobs = draft;
    this.#revision++;
    const receipt = { tenant, requestId, revision: this.#revision, changed };
    this.#receipts.set(requestId, structuredClone(receipt));
    return structuredClone(receipt);
  }

  #ready(job) {
    return job.deps.every(id => {
      const parent = this.#jobs.get(id);
      return parent && !['queued', 'running'].includes(parent.state);
    });
  }

  claim(tenant, worker, now, ttl) {
    if (!Number.isFinite(now) || !Number.isFinite(ttl) || ttl <= 0) throw Error('Invalid clock/TTL');
    let changed = false;
    for (const job of this.#jobs.values()) {
      if (job.tenant !== tenant || job.state !== 'running' || job.lease.until > now) continue;
      job.state = job.attempts < job.maxAttempts ? 'queued' : 'failed';
      job.lease = null;
      changed = true;
    }
    const job = [...this.#jobs.values()].find(job => job.tenant === tenant && job.state === 'queued' && this.#ready(job));
    if (!job) {
      if (changed) this.#revision++;
      return null;
    }
    job.state = 'running';
    job.attempts++;
    job.lease = { worker, epoch: job.attempts, until: now + ttl };
    this.#revision++;
    return { tenant, id: job.id, worker, epoch: job.lease.epoch };
  }

  settle(token, now, succeeded) {
    const job = this.#jobs.get(token.id);
    if (!job || job.tenant !== token.tenant || job.state !== 'running') return false;
    const lease = job.lease;
    if (lease.worker !== token.worker || token.epoch > lease.epoch || now >= lease.until) return false;
    job.state = succeeded ? 'done' : job.attempts < job.maxAttempts ? 'queued' : 'failed';
    job.lease = null;
    this.#revision++;
    return true;
  }
}
