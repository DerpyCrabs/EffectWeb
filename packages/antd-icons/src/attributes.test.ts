// @vitest-environment happy-dom
import { renderView } from 'effectweb/testing';
import { expect, it } from 'vitest';
import { antDesignIcon, type AntDesignIconProps } from './attributes.js';

it('shares icon geometry without sharing DOM nodes, titles or colours', () => {
  const Icon = antDesignIcon('sample', '0 0 16 16', [
    { tag: 'g', attrs: {}, children: [{ tag: 'circle', attrs: { r: 4 } }] },
  ]);
  const a = document.createElement('div');
  const b = document.createElement('div');
  const first = renderView<AntDesignIconProps>(a, Icon, { title: 'First', twoToneColor: 'red' });
  const second = renderView(b, Icon, { title: 'Second', twoToneColor: 'blue' });
  try {
    expect(a.querySelector('g > circle')?.getAttribute('r')).toBe('4');
    expect(b.querySelector('g > circle')?.getAttribute('r')).toBe('4');
    first.update({ size: 20 });
    expect(a.querySelector('title')).toBeNull();
    expect(b.querySelector('title')?.textContent).toBe('Second');
    expect(b.querySelector('svg')?.style.getPropertyValue('--ant-icon-primary')).toBe('blue');
  } finally {
    first.dispose();
    second.dispose();
  }
});
