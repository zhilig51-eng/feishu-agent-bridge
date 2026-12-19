import type { Job } from './routing'

export function planReceipt(
    job: Pick<Job, 'id' | 'thread'>,
    configured: string,
    batch: string,
) {
    if (job.thread || !configured.trim() || !batch) return
    return { anchor: job.id, text: configured, uuid: batch + '-receipt' }
}
