// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiMocks = vi.hoisted(() => ({
  getClubhouseStatus: vi.fn(),
  getClubdeckAvailability: vi.fn(),
  startClubhouseAuth: vi.fn(),
  completeClubhouseAuth: vi.fn(),
  connectClubhouseWithToken: vi.fn(),
  disconnectClubhouse: vi.fn(),
  importClubhouseFromClubdeck: vi.fn(),
}));

vi.mock('../api', () => apiMocks);
vi.mock('../RoomsPanel', () => ({ RoomsPanel: () => null }));

import { ClubhouseWidget, LAST_PHONE_KEY, readLastPhone } from '../ClubhouseWidget';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

async function mountWidget() {
  act(() => {
    root.render(<ClubhouseWidget />);
  });
  await flush();
}

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  apiMocks.getClubhouseStatus.mockResolvedValue({
    connected: false,
    user_id: null,
    username: null,
    name: null,
    photo_url: null,
  });
  apiMocks.getClubdeckAvailability.mockResolvedValue({
    available: false,
    username: null,
    name: null,
    reason: null,
  });
  apiMocks.startClubhouseAuth.mockResolvedValue({ success: true });
  apiMocks.completeClubhouseAuth.mockResolvedValue({
    connected: true,
    user_id: 42,
    username: 'tester',
    name: 'Tester',
    photo_url: null,
  });
  apiMocks.disconnectClubhouse.mockResolvedValue({
    connected: false,
    user_id: null,
    username: null,
    name: null,
    photo_url: null,
  });

  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

describe('ClubhouseWidget last-used phone number', () => {
  it('starts empty with Send code disabled when localStorage has no saved number', async () => {
    await mountWidget();

    const phoneInput = container.querySelector<HTMLInputElement>('input[type="tel"]');
    const submit = container.querySelector<HTMLButtonElement>('button[type="submit"]');

    expect(phoneInput).not.toBeNull();
    expect(phoneInput?.value).toBe('');
    expect(submit?.textContent).toBe('Send code');
    expect(submit?.disabled).toBe(true);
  });

  it('saves the phone number to localStorage when sending a code', async () => {
    await mountWidget();

    const phoneInput = container.querySelector<HTMLInputElement>('input[type="tel"]')!;
    const form = container.querySelector<HTMLFormElement>('form')!;

    await act(async () => {
      setInputValue(phoneInput, '+15551234567');
    });

    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    expect(apiMocks.startClubhouseAuth).toHaveBeenCalledWith('+15551234567');
    expect(localStorage.getItem(LAST_PHONE_KEY)).toBe('+15551234567');
  });

  it('pre-populates the saved number and allows pressing Send code without typing', async () => {
    localStorage.setItem(LAST_PHONE_KEY, '+15551234567');
    await mountWidget();

    const phoneInput = container.querySelector<HTMLInputElement>('input[type="tel"]')!;
    const submit = container.querySelector<HTMLButtonElement>('button[type="submit"]')!;

    expect(phoneInput.value).toBe('+15551234567');
    expect(submit.textContent).toBe('Send code');
    expect(submit.disabled).toBe(false);

    await act(async () => {
      submit.click();
    });
    await flush();

    expect(apiMocks.startClubhouseAuth).toHaveBeenCalledWith('+15551234567');
  });

  it('updates localStorage when verifying from the "I have a code" tab', async () => {
    await mountWidget();

    const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    const haveCodeTab = tabs.find((t) => t.textContent === 'I have a code')!;

    await act(async () => {
      haveCodeTab.click();
    });

    const phoneInput = container.querySelector<HTMLInputElement>('input[type="tel"]')!;
    const codeInput = container.querySelector<HTMLInputElement>('input[inputmode="numeric"]')!;
    const form = container.querySelector<HTMLFormElement>('form')!;

    await act(async () => {
      setInputValue(phoneInput, '+15559876543');
      setInputValue(codeInput, '123456');
    });

    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    expect(apiMocks.completeClubhouseAuth).toHaveBeenCalledWith('+15559876543', '123456');
    expect(localStorage.getItem(LAST_PHONE_KEY)).toBe('+15559876543');
  });

  it('keeps the saved number pre-filled after disconnecting', async () => {
    localStorage.setItem(LAST_PHONE_KEY, '+15551234567');
    apiMocks.getClubhouseStatus
      .mockResolvedValueOnce({
        connected: true,
        user_id: 42,
        username: 'tester',
        name: 'Tester',
        photo_url: null,
      })
      .mockResolvedValueOnce({
        connected: false,
        user_id: null,
        username: null,
        name: null,
        photo_url: null,
      });

    await mountWidget();

    const disconnect = container.querySelector<HTMLButtonElement>('.ch-btn-disconnect')!;
    await act(async () => {
      disconnect.click();
    });
    await flush();

    const phoneInput = container.querySelector<HTMLInputElement>('input[type="tel"]')!;
    const submit = container.querySelector<HTMLButtonElement>('button[type="submit"]')!;

    expect(apiMocks.disconnectClubhouse).toHaveBeenCalledTimes(1);
    expect(phoneInput.value).toBe('+15551234567');
    expect(submit.textContent).toBe('Send code');
    expect(submit.disabled).toBe(false);
  });

  it('returns empty string for malformed values or when localStorage.getItem throws', () => {
    localStorage.setItem(LAST_PHONE_KEY, 'not-a-phone');
    expect(readLastPhone()).toBe('');

    const spy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage blocked');
    });
    try {
      expect(readLastPhone()).toBe('');
    } finally {
      spy.mockRestore();
    }
  });
});
