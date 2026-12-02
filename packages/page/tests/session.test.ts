import { describe, expect, test } from 'bun:test'
import { matchesBlock, SESSION_OPTIONS, sessionOf } from '../src/browser'

describe('matchesBlock', () => {
  test('matches substrings and * globs case-insensitively', () => {
    expect(matchesBlock('https://www.google-analytics.com/g/collect?v=2', ['google-analytics.com'])).toBe(true)
    expect(matchesBlock('https://CDN.Example.com/ads/banner.js', ['*example.com/ads/*'])).toBe(true)
    expect(matchesBlock('https://cdn.example.com/app.js', ['*example.com/ads/*'])).toBe(false)
    expect(matchesBlock('https://example.com/app.js', [])).toBe(false)
  })
})

describe('sessionOf', () => {
  test('preserves legacy fill-click-hover-focus order when raw args are omitted', () => {
    const session = sessionOf({
      fill: ['#name=Alice'],
      click: ['#open', '#save'],
      hover: ['.menu'],
      focus: ['#email'],
      insecure: true,
      scroll: true,
      block: ['*analytics*'],
    })

    expect(session.insecure).toBe(true)
    expect(session.scroll).toBe(true)
    expect(session.blocks).toEqual(['*analytics*'])
    expect(session.steps).toEqual([
      { kind: 'fill', selector: '#name', value: 'Alice' },
      { kind: 'click', selector: '#open' },
      { kind: 'click', selector: '#save' },
      { kind: 'hover', selector: '.menu' },
      { kind: 'focus', selector: '#email' },
    ])
  })

  test('preserves exact CLI order of interactions when raw args are given, ignoring values of other options', () => {
    const args = [
      'index.html',
      '-H',
      'X-Note: --click',
      '--click',
      '#open',
      '--fill=#name=hi=there',
      '--hover',
      '.tip',
      '--click=#save',
      '--focus',
      '#done',
      '--',
      '--click',
      '#ignored',
    ]
    const session = sessionOf(
      {
        header: ['X-Note: --click'],
        click: ['#open', '#save'],
        fill: ['#name=hi=there'],
        hover: ['.tip'],
        focus: ['#done'],
      },
      args,
      SESSION_OPTIONS,
    )

    expect(session.steps).toEqual([
      { kind: 'click', selector: '#open' },
      { kind: 'fill', selector: '#name', value: 'hi=there' },
      { kind: 'hover', selector: '.tip' },
      { kind: 'click', selector: '#save' },
      { kind: 'focus', selector: '#done' },
    ])
  })

  test('refuses an empty --block pattern', () => {
    expect(() => sessionOf({ block: [''] })).toThrow('--block takes a non-empty URL pattern')
  })
})
