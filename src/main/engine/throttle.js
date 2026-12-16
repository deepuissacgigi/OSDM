import { sleep } from './util.js'

/**
 * Token bucket rate limiter. rate is bytes per second; 0 means unlimited.
 * Callers may go into "debt" and then wait it off, which keeps the
 * implementation simple and fair across many concurrent streams.
 */
export class TokenBucket {
  constructor (rate = 0) {
    this.rate = 0
    this.tokens = 0
    this.last = Date.now()
    this.setRate(rate)
  }

  setRate (rate) {
    rate = Math.max(0, Math.floor(Number(rate) || 0))
    if (rate !== this.rate) {
      this.rate = rate
      this.tokens = 0
      this.last = Date.now()
    }
  }

  async take (n) {
    if (!this.rate) return
    const now = Date.now()
    this.tokens = Math.min(this.rate, this.tokens + ((now - this.last) / 1000) * this.rate)
    this.last = now
    this.tokens -= n
    if (this.tokens < 0) {
      await sleep(Math.min(5000, (-this.tokens / this.rate) * 1000))
    }
  }
}
