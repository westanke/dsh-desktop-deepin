/**
 * Tests for pairing `will-attach-webview` leases with `did-attach-webview`
 * guests. The queue is the only state that survives between those two Electron
 * events, so these cases pin the pairing order and the bounded-growth rules
 * that keep a destroyed-before-`dom-ready` guest from leaking its lease.
 *
 * @module browser-lease-tracker
 */

import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'

import { PendingGuestAttachments } from './browser-lease-tracker.js'

/** @returns {object} an opaque stand-in for an owner `WebContents`. */
function owner() {
  return {}
}

describe('PendingGuestAttachments', () => {
  it('pairs attach events with the oldest reservation, in order', () => {
    const queue = new PendingGuestAttachments()
    const window = owner()

    assert.equal(queue.reserve(window, 'lease-a'), undefined)
    assert.equal(queue.reserve(window, 'lease-b'), undefined)
    assert.equal(queue.size(window), 2)

    assert.equal(queue.take(window), 'lease-a')
    assert.equal(queue.take(window), 'lease-b')
    assert.equal(queue.take(window), undefined)
    assert.equal(queue.size(window), 0)
  })

  it('keeps owners independent', () => {
    const queue = new PendingGuestAttachments()
    const first = owner()
    const second = owner()

    queue.reserve(first, 'lease-first')
    queue.reserve(second, 'lease-second')

    assert.equal(queue.take(second), 'lease-second')
    assert.equal(queue.size(first), 1)
    assert.equal(queue.take(first), 'lease-first')
  })

  it('does not duplicate an id that is already pending', () => {
    const queue = new PendingGuestAttachments()
    const window = owner()

    queue.reserve(window, 'lease-a')
    queue.reserve(window, 'lease-a')

    assert.equal(queue.size(window), 1)
    assert.equal(queue.take(window), 'lease-a')
    assert.equal(queue.take(window), undefined)
  })

  it('never queues a lease that failed validation', () => {
    // The caller only reserves after the ownership/partition checks pass, so a
    // preventDefault path leaves the queue untouched.
    const queue = new PendingGuestAttachments()
    const window = owner()

    assert.equal(queue.take(window), undefined)
    assert.equal(queue.size(window), 0)
  })

  it('evicts the oldest reservation when the bounded queue overflows', () => {
    const queue = new PendingGuestAttachments(2)
    const window = owner()

    assert.equal(queue.reserve(window, 'lease-a'), undefined)
    assert.equal(queue.reserve(window, 'lease-b'), undefined)
    assert.equal(queue.reserve(window, 'lease-c'), 'lease-a')
    assert.deepEqual([queue.take(window), queue.take(window)], ['lease-b', 'lease-c'])
    assert.equal(queue.size(window), 0)
  })

  it('forgets a released reservation without disturbing later ones', () => {
    const queue = new PendingGuestAttachments()
    const window = owner()

    queue.reserve(window, 'lease-a')
    queue.reserve(window, 'lease-b')
    queue.reserve(window, 'lease-c')

    assert.equal(queue.forget(window, 'lease-b'), true)
    assert.equal(queue.forget(window, 'lease-b'), false)
    assert.deepEqual([queue.take(window), queue.take(window)], ['lease-a', 'lease-c'])
    assert.equal(queue.size(window), 0)
  })

  it('clears every reservation for one owner only', () => {
    const queue = new PendingGuestAttachments()
    const first = owner()
    const second = owner()

    queue.reserve(first, 'lease-a')
    queue.reserve(first, 'lease-b')
    queue.reserve(second, 'lease-c')

    assert.deepEqual(queue.clear(first).sort(), ['lease-a', 'lease-b'])
    assert.equal(queue.size(first), 0)
    assert.equal(queue.take(second), 'lease-c')
    assert.deepEqual(queue.clear(second), [])
  })

  it('rejects unusable limits and ids', () => {
    for (const limit of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => new PendingGuestAttachments(limit), TypeError, String(limit))
    }
    const queue = new PendingGuestAttachments()
    const window = owner()
    /** @type {unknown[]} */
    const invalidIds = ['', undefined, null, 42]
    for (const id of invalidIds) {
      assert.throws(() => queue.reserve(window, /** @type {string} */ (id)), TypeError, String(id))
    }
  })
})
