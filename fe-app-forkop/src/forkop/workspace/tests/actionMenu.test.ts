// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { createActionMenu } from '../actionMenu';

afterEach(() => document.body.replaceChildren());

function openMenu() {
  const item = document.createElement('button');
  const menu = createActionMenu('More', [item], { open: true });
  const trigger = menu.querySelector('summary')!;
  document.body.append(menu);
  item.focus();
  return { item, menu, trigger };
}

it('returns focus to its own visible trigger after activating an item', () => {
  const { item, menu, trigger } = openMenu();
  item.click();
  expect(menu.open).toBe(false);
  expect(document.activeElement).toBe(trigger);
});

it('does not take focus from the destination of an action', () => {
  const { item, menu, trigger } = openMenu();
  const destination = document.createElement('button');
  document.body.append(destination);
  const restore = vi.spyOn(trigger, 'focus');
  item.onclick = () => destination.focus();
  item.click();
  expect(menu.open).toBe(false);
  expect(restore).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(destination);
});

it.each(['removed', 'hidden', 'inactive'])(
  'does not return focus to a trigger that became %s during its action',
  (reason) => {
    const { item, menu, trigger } = openMenu();
    const restore = vi.spyOn(trigger, 'focus');
    item.onclick = () => {
      if (reason === 'removed') menu.remove();
      if (reason === 'hidden') menu.hidden = true;
      if (reason === 'inactive') menu.dataset.tabActive = 'false';
    };
    item.click();
    expect(restore).not.toHaveBeenCalled();
  },
);
