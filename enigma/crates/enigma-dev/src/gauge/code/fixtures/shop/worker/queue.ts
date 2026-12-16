/** A receipt email that waits for the worker. */
export interface EmailJob {
  to: string;
  subject: string;
  body: string;
}

const pending: EmailJob[] = [];

/** Add a job at the end of the queue. */
export function enqueue(job: EmailJob): void {
  pending.push(job);
}

/** Take the oldest job, or undefined when the queue is empty. */
export function next(): EmailJob | undefined {
  return pending.shift();
}
