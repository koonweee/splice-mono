import { renderToString } from 'react-dom/server'
import { MantineProvider, Title } from '@mantine/core'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { encodeAppearance } from '../../lib/appearance-preferences'
import { SettingsPage } from '../../components/pages/SettingsPage'
import { validateSettingsSearch } from '../../lib/route-search'
import type * as SessionModule from '../../lib/session'
import type * as ReactQuery from '@tanstack/react-query'
import type * as SpliceAPI from '../../api/clients/spliceAPI'

const mockFns = vi.hoisted(() => ({
  useQueryClientMock: vi.fn(),
  onTabChangeMock: vi.fn(),
  useUserControllerMeMock: vi.fn(),
  useUserControllerUpdateSettingsMock: vi.fn(),
  analysisRulesSectionMock: vi.fn(),
  categorizationRulesSectionMock: vi.fn(),
  customCategoriesSectionMock: vi.fn(),
  personalAccessTokenSectionMock: vi.fn(),
  recurringManualTransactionsSectionMock: vi.fn(),
  loadCurrentDeviceNotificationStateMock: vi.fn(),
  enableCurrentDeviceNotificationsMock: vi.fn(),
  disableCurrentDeviceNotificationsMock: vi.fn(),
  updateNewSyncedTransactionsPreferenceMock: vi.fn(),
  updateBankLinkNeedsAttentionPreferenceMock: vi.fn(),
  updateNotificationsMutateAsyncMock: vi.fn(),
}))

vi.mock('../../lib/session', async () => ({
  ...(await vi.importActual<typeof SessionModule>('../../lib/session')),
  useCurrentUser: mockFns.useUserControllerMeMock,
}))

vi.mock('@tanstack/react-query', async () => {
  const actual: typeof ReactQuery = await vi.importActual(
    '@tanstack/react-query',
  )

  return {
    ...actual,
    useQueryClient: mockFns.useQueryClientMock,
  }
})

vi.mock('../../api/clients/spliceAPI', async () => {
  const actual: typeof SpliceAPI = await vi.importActual(
    '../../api/clients/spliceAPI',
  )

  return {
    ...actual,
    useUserControllerMe: mockFns.useUserControllerMeMock,
    useUserControllerUpdateSettings:
      mockFns.useUserControllerUpdateSettingsMock,
  }
})

vi.mock('../../lib/notifications/browser-push', () => ({
  loadCurrentDeviceNotificationState:
    mockFns.loadCurrentDeviceNotificationStateMock,
  enableCurrentDeviceNotifications:
    mockFns.enableCurrentDeviceNotificationsMock,
  disableCurrentDeviceNotifications:
    mockFns.disableCurrentDeviceNotificationsMock,
  updateNewSyncedTransactionsPreference:
    mockFns.updateNewSyncedTransactionsPreferenceMock,
  updateBankLinkNeedsAttentionPreference:
    mockFns.updateBankLinkNeedsAttentionPreferenceMock,
}))

vi.mock('../../components/settings/PersonalAccessTokenSection', () => ({
  PersonalAccessTokenSection: () => {
    mockFns.personalAccessTokenSectionMock()

    return (
      <div data-testid="pat-section">
        <Title order={3}>Personal access tokens</Title>
      </div>
    )
  },
}))

vi.mock('../../components/settings/CustomCategoriesSection', () => ({
  CustomCategoriesSection: () => {
    mockFns.customCategoriesSectionMock()

    return <div data-testid="custom-categories-section">Custom categories</div>
  },
}))

vi.mock('../../components/settings/AnalysisRulesSection', () => ({
  AnalysisRulesSection: (props: unknown) => {
    mockFns.analysisRulesSectionMock(props)

    return <div data-testid="analysis-rules-section">Analysis rules</div>
  },
}))

vi.mock('../../components/settings/CategorizationRulesSection', () => ({
  CategorizationRulesSection: () => {
    mockFns.categorizationRulesSectionMock()

    return (
      <div data-testid="categorization-rules-section">Categorization rules</div>
    )
  },
}))

vi.mock('../../components/settings/RecurringManualTransactionsSection', () => ({
  RecurringManualTransactionsSection: () => {
    mockFns.recurringManualTransactionsSectionMock()

    return (
      <div data-testid="recurring-manual-transactions-section">
        Recurring transactions
      </div>
    )
  },
}))

let queryClientState: {
  ensureQueryData: ReturnType<typeof vi.fn>
  invalidateQueries: ReturnType<typeof vi.fn>
}

let meState: {
  data: {
    settings: {
      appearance?: {
        mode: string
        accent: string | null
        monospaceAmounts?: boolean
      } | null
      currency: string | null
      timezone: string | null
      hideZeroBalanceAccounts?: boolean | null
      neutralizationLookaroundDays?: number | null
      analysisSankeyEnabled?: boolean | null
      notifications?: {
        appIconBadge?: boolean | null
        transactions?: {
          newSyncedTransactions?: boolean | null
        } | null
        bankLinks?: {
          needsAttention?: boolean | null
        } | null
      } | null
    }
  } | null
  isLoading: boolean
  error: Error | null
}

let updateSettingsState: {
  mutate: ReturnType<typeof vi.fn>
  mutateAsync: ReturnType<typeof vi.fn>
  isPending: boolean
  isError: boolean
  isSuccess: boolean
}

let updateAnalysisSankeyState: {
  mutate: ReturnType<typeof vi.fn>
  mutateAsync: ReturnType<typeof vi.fn>
  isPending: boolean
  isError: boolean
  isSuccess: boolean
}

let updateSettingsHookCallCount = 0

let localStorageState: {
  getItem: ReturnType<typeof vi.fn>
  setItem: ReturnType<typeof vi.fn>
  removeItem: ReturnType<typeof vi.fn>
  clear: ReturnType<typeof vi.fn>
}

function renderSettingsPage() {
  return render(
    <MantineProvider>
      <SettingsPage
        onTabChange={mockFns.onTabChangeMock}
        {...validateSettingsSearch(
          Object.fromEntries(new URLSearchParams(window.location.search)),
        )}
      />
    </MantineProvider>,
  )
}

function installMockLocalStorage() {
  const store = new Map<string, string>()
  localStorageState = {
    getItem: vi.fn((key: string) => store.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => {
      store.set(key, value)
    }),
    removeItem: vi.fn((key: string) => {
      store.delete(key)
    }),
    clear: vi.fn(() => {
      store.clear()
    }),
  }

  Object.defineProperty(window, 'localStorage', {
    value: localStorageState,
    configurable: true,
  })
}

beforeEach(() => {
  window.history.replaceState(null, '', '/settings')
  window.HTMLElement.prototype.scrollIntoView = vi.fn()
  installMockLocalStorage()

  queryClientState = {
    ensureQueryData: vi.fn().mockResolvedValue(undefined),
    invalidateQueries: vi.fn(),
  }

  meState = {
    data: {
      settings: {
        appearance: { mode: 'dark', accent: '#83b59b' },
        currency: 'USD',
        timezone: 'UTC',
        hideZeroBalanceAccounts: false,
        neutralizationLookaroundDays: 60,
        analysisSankeyEnabled: false,
        notifications: {
          transactions: {
            newSyncedTransactions: true,
          },
          bankLinks: {
            needsAttention: true,
          },
        },
      },
    },
    isLoading: false,
    error: null,
  }

  updateSettingsState = {
    mutate: vi.fn(),
    mutateAsync: vi.fn().mockResolvedValue({}),
    isPending: false,
    isError: false,
    isSuccess: false,
  }
  updateAnalysisSankeyState = {
    mutate: vi.fn(),
    mutateAsync: vi.fn().mockResolvedValue({}),
    isPending: false,
    isError: false,
    isSuccess: false,
  }
  mockFns.updateNotificationsMutateAsyncMock.mockResolvedValue({})
  updateSettingsHookCallCount = 0

  mockFns.useQueryClientMock.mockImplementation(() => queryClientState)
  mockFns.useUserControllerMeMock.mockImplementation(() => meState)
  mockFns.useUserControllerUpdateSettingsMock.mockImplementation(() => {
    const mutation =
      updateSettingsHookCallCount % 4 === 1
        ? updateAnalysisSankeyState
        : updateSettingsHookCallCount % 4 === 3
          ? {
              ...updateSettingsState,
              mutateAsync: mockFns.updateNotificationsMutateAsyncMock,
            }
          : updateSettingsState
    updateSettingsHookCallCount += 1
    return mutation
  })
  mockFns.loadCurrentDeviceNotificationStateMock.mockResolvedValue({
    supported: 'supported',
    subscribed: false,
  })
  mockFns.enableCurrentDeviceNotificationsMock.mockResolvedValue(undefined)
  mockFns.disableCurrentDeviceNotificationsMock.mockResolvedValue(undefined)
  mockFns.updateNewSyncedTransactionsPreferenceMock.mockResolvedValue(undefined)
  mockFns.updateBankLinkNeedsAttentionPreferenceMock.mockResolvedValue(
    undefined,
  )

  Object.defineProperty(window, 'matchMedia', {
    value: vi.fn().mockImplementation(() => ({
      matches: false,
      media: '',
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
    configurable: true,
  })

  Object.defineProperty(window, 'ResizeObserver', {
    value: vi.fn().mockImplementation(() => ({
      observe: vi.fn(),
      unobserve: vi.fn(),
      disconnect: vi.fn(),
    })),
    configurable: true,
  })
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('SettingsPage', () => {
  it('cancels an invalid custom accent without saving or leaving the invalid draft behind', () => {
    renderSettingsPage()
    const input = screen.getByLabelText<HTMLInputElement>('Custom accent')
    fireEvent.change(input, { target: { value: '#12' } })
    expect(
      screen.getByRole<HTMLButtonElement>('button', {
        name: /save changes/i,
      }).disabled,
    ).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: /^Cancel$/i }))
    expect(screen.getByLabelText<HTMLInputElement>('Custom accent').value).toBe(
      '#83b59b',
    )
    expect(updateSettingsState.mutate).not.toHaveBeenCalled()
  })

  it('prepares list data on pointer, keyboard, and touch intent without mounting the section or fetching security inventory', () => {
    renderSettingsPage()
    fireEvent.pointerEnter(screen.getByRole('tab', { name: 'Categories' }))
    expect(queryClientState.ensureQueryData).toHaveBeenCalledTimes(1)
    expect(mockFns.customCategoriesSectionMock).not.toHaveBeenCalled()
    fireEvent.focus(screen.getByRole('tab', { name: 'Analysis' }))
    expect(queryClientState.ensureQueryData).toHaveBeenCalledTimes(2)
    fireEvent.touchStart(screen.getByRole('tab', { name: 'Recurring' }))
    expect(queryClientState.ensureQueryData).toHaveBeenCalledTimes(3)
    fireEvent.pointerEnter(screen.getByRole('tab', { name: 'Access' }))
    fireEvent.focus(screen.getByRole('tab', { name: 'Access' }))
    fireEvent.touchStart(screen.getByRole('tab', { name: 'Access' }))
    expect(queryClientState.ensureQueryData).toHaveBeenCalledTimes(3)
    expect(mockFns.personalAccessTokenSectionMock).not.toHaveBeenCalled()
  })

  it('shows settings sections in separate tabs and mounts only the selected section', async () => {
    renderSettingsPage()

    expect(
      screen.getByRole('heading', { name: /^settings$/i, level: 1 }),
    ).toBeTruthy()
    expect(
      screen
        .getByRole('tab', { name: /general/i })
        .getAttribute('aria-selected'),
    ).toBe('true')
    expect(screen.getByTestId('settings-card')).toBeTruthy()

    expect(mockFns.personalAccessTokenSectionMock).not.toHaveBeenCalled()
    expect(mockFns.customCategoriesSectionMock).not.toHaveBeenCalled()
    expect(mockFns.analysisRulesSectionMock).not.toHaveBeenCalled()
    expect(mockFns.categorizationRulesSectionMock).not.toHaveBeenCalled()
    expect(
      mockFns.recurringManualTransactionsSectionMock,
    ).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('tab', { name: /access/i }))
    expect(
      screen
        .getByRole('tab', { name: /access/i })
        .getAttribute('aria-selected'),
    ).toBe('true')
    expect(
      await screen.findByRole('heading', {
        name: /personal access tokens/i,
        level: 3,
      }),
    ).toBeTruthy()
    expect(mockFns.onTabChangeMock).toHaveBeenLastCalledWith('access')

    fireEvent.click(screen.getByRole('tab', { name: /notifications/i }))
    expect(
      screen
        .getByRole('tab', { name: /notifications/i })
        .getAttribute('aria-selected'),
    ).toBe('true')
    expect(
      screen.getByRole('switch', {
        name: /enable notifications on this device/i,
      }),
    ).toBeTruthy()
    expect(
      screen.getByRole('switch', { name: /new uncategorized transactions/i }),
    ).toBeTruthy()
    expect(
      screen.getByRole('switch', {
        name: /bank connections need attention/i,
      }),
    ).toBeTruthy()
    expect(mockFns.onTabChangeMock).toHaveBeenLastCalledWith('notifications')

    fireEvent.click(screen.getByRole('tab', { name: /categories/i }))
    expect(
      screen
        .getByRole('tab', { name: /categories/i })
        .getAttribute('aria-selected'),
    ).toBe('true')
    expect(await screen.findByTestId('custom-categories-section')).toBeTruthy()
    expect(mockFns.onTabChangeMock).toHaveBeenLastCalledWith('categories')

    fireEvent.click(screen.getByRole('tab', { name: /analysis/i }))
    expect(
      screen
        .getByRole('tab', { name: /analysis/i })
        .getAttribute('aria-selected'),
    ).toBe('true')
    expect(await screen.findByTestId('analysis-rules-section')).toBeTruthy()
    expect(
      screen.getByRole('switch', {
        name: /use sankey diagram on analysis/i,
      }),
    ).toBeTruthy()
    expect(mockFns.analysisRulesSectionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        lookaroundSetting: expect.objectContaining({
          value: 60,
          onSave: expect.any(Function),
        }),
      }),
    )
    expect(mockFns.onTabChangeMock).toHaveBeenLastCalledWith('analysis')

    fireEvent.click(screen.getByRole('tab', { name: /categorization/i }))
    expect(
      screen
        .getByRole('tab', { name: /categorization/i })
        .getAttribute('aria-selected'),
    ).toBe('true')
    expect(
      await screen.findByTestId('categorization-rules-section'),
    ).toBeTruthy()
    expect(mockFns.onTabChangeMock).toHaveBeenLastCalledWith('categorization')

    fireEvent.click(screen.getByRole('tab', { name: /recurring/i }))
    expect(
      screen
        .getByRole('tab', { name: /recurring/i })
        .getAttribute('aria-selected'),
    ).toBe('true')
    expect(
      await screen.findByTestId('recurring-manual-transactions-section'),
    ).toBeTruthy()
    expect(mockFns.onTabChangeMock).toHaveBeenLastCalledWith('recurring')

    expect(screen.queryByRole('tab', { name: /mcp/i })).toBeNull()
  })

  it('falls back to General for the removed MCP tab URL', () => {
    window.history.replaceState(null, '', '/settings?tab=mcp')

    renderSettingsPage()

    expect(
      screen
        .getByRole('tab', { name: /general/i })
        .getAttribute('aria-selected'),
    ).toBe('true')
    expect(screen.queryByRole('tab', { name: /mcp/i })).toBeNull()
  })

  it('previews, cancels and saves the amount-font preference with General settings', () => {
    const dispatch = vi.spyOn(window, 'dispatchEvent')
    updateSettingsState.mutate.mockImplementation((_variables, options) => {
      options?.onSuccess?.({}, undefined, undefined)
    })
    renderSettingsPage()
    const toggle = screen.getByRole<HTMLInputElement>('switch', {
      name: 'Use monospace font for amounts',
    })
    expect(toggle.checked).toBe(false)
    fireEvent.click(toggle)
    expect(toggle.checked).toBe(true)
    expect(
      dispatch.mock.calls.some(
        ([event]) =>
          event instanceof CustomEvent &&
          event.detail?.monospaceAmounts === true,
      ),
    ).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: /^Cancel$/ }))
    expect(toggle.checked).toBe(false)
    fireEvent.click(toggle)
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }))
    expect(updateSettingsState.mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          appearance: {
            mode: 'dark',
            accent: '#83b59b',
            monospaceAmounts: true,
          },
        }),
      }),
      expect.any(Object),
    )
    expect(localStorageState.setItem).toHaveBeenCalledWith(
      'splice:appearance',
      encodeAppearance({
        mode: 'dark',
        accent: '#83b59b',
        monospaceAmounts: true,
      }),
    )
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: /save changes/i })
        .disabled,
    ).toBe(true)
  })

  it('loads the saved amount-font choice and locks the toggle during save', () => {
    meState.data!.settings.appearance = {
      mode: 'dark',
      accent: '#83b59b',
      monospaceAmounts: true,
    }
    updateSettingsState.isPending = true
    renderSettingsPage()
    const toggle = screen.getByRole<HTMLInputElement>('switch', {
      name: 'Use monospace font for amounts',
    })
    expect(toggle.checked).toBe(true)
    expect(toggle.disabled).toBe(true)
  })

  it('retains a failed amount-font draft without persisting it', () => {
    updateSettingsState.mutate.mockImplementation((_variables, options) => {
      options?.onError?.(new Error('Save failed'), undefined, undefined)
    })
    renderSettingsPage()
    localStorageState.setItem.mockClear()
    const toggle = screen.getByRole<HTMLInputElement>('switch', {
      name: 'Use monospace font for amounts',
    })
    fireEvent.click(toggle)
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }))
    expect(toggle.checked).toBe(true)
    expect(localStorageState.setItem).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: /^Cancel$/ }))
    expect(toggle.checked).toBe(false)
  })

  it('saves the hide zero balance accounts setting', () => {
    renderSettingsPage()

    fireEvent.click(
      screen.getByRole('switch', { name: /hide zero balances on home/i }),
    )
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }))

    expect(updateSettingsState.mutate).toHaveBeenCalledTimes(1)
    expect(updateSettingsState.mutate.mock.calls[0][0]).toEqual({
      data: {
        appearance: { mode: 'dark', accent: '#83b59b' },
        currency: 'USD',
        timezone: 'UTC',
        hideZeroBalanceAccounts: true,
      },
    })
  })

  it('preserves a dirty General draft across unrelated preference refetches', async () => {
    const { rerender } = renderSettingsPage()

    fireEvent.click(screen.getByPlaceholderText('Select currency'))
    fireEvent.click(screen.getByRole('option', { name: /EUR - Euro/i }))

    fireEvent.click(screen.getByRole('tab', { name: /analysis/i }))
    fireEvent.click(
      screen.getByRole('switch', {
        name: /use sankey diagram on analysis/i,
      }),
    )
    await waitFor(() => {
      expect(updateAnalysisSankeyState.mutateAsync).toHaveBeenCalled()
    })
    meState.data = {
      settings: {
        ...meState.data!.settings,
        analysisSankeyEnabled: true,
      },
    }
    rerender(
      <MantineProvider>
        <SettingsPage
          onTabChange={mockFns.onTabChangeMock}
          {...validateSettingsSearch(
            Object.fromEntries(new URLSearchParams(window.location.search)),
          )}
        />
      </MantineProvider>,
    )

    fireEvent.click(screen.getByRole('tab', { name: /notifications/i }))
    await waitFor(() => {
      expect(
        screen.getByRole('switch', {
          name: /enable notifications on this device/i,
        }),
      ).toBeTruthy()
    })
    fireEvent.click(
      screen.getByRole('switch', {
        name: /enable notifications on this device/i,
      }),
    )
    await waitFor(() => {
      expect(mockFns.enableCurrentDeviceNotificationsMock).toHaveBeenCalled()
    })
    meState.data = {
      settings: { ...meState.data.settings },
    }
    rerender(
      <MantineProvider>
        <SettingsPage
          onTabChange={mockFns.onTabChangeMock}
          {...validateSettingsSearch(
            Object.fromEntries(new URLSearchParams(window.location.search)),
          )}
        />
      </MantineProvider>,
    )

    fireEvent.click(
      screen.getByRole('switch', { name: /new uncategorized transactions/i }),
    )
    await waitFor(() => {
      expect(mockFns.updateNotificationsMutateAsyncMock).toHaveBeenCalled()
    })
    meState.data = {
      settings: {
        ...meState.data.settings,
        notifications: {
          ...meState.data.settings.notifications,
          transactions: { newSyncedTransactions: false },
        },
      },
    }
    rerender(
      <MantineProvider>
        <SettingsPage
          onTabChange={mockFns.onTabChangeMock}
          {...validateSettingsSearch(
            Object.fromEntries(new URLSearchParams(window.location.search)),
          )}
        />
      </MantineProvider>,
    )

    fireEvent.click(
      screen.getByRole('switch', {
        name: /bank connections need attention/i,
      }),
    )
    await waitFor(() => {
      expect(mockFns.updateNotificationsMutateAsyncMock).toHaveBeenCalled()
    })
    meState.data = {
      settings: {
        ...meState.data.settings,
        notifications: {
          ...meState.data.settings.notifications,
          bankLinks: { needsAttention: false },
        },
      },
    }
    rerender(
      <MantineProvider>
        <SettingsPage
          onTabChange={mockFns.onTabChangeMock}
          {...validateSettingsSearch(
            Object.fromEntries(new URLSearchParams(window.location.search)),
          )}
        />
      </MantineProvider>,
    )

    fireEvent.click(screen.getByRole('tab', { name: /general/i }))
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }))

    expect(updateSettingsState.mutate).toHaveBeenCalledWith(
      {
        data: {
          appearance: { mode: 'dark', accent: '#83b59b' },
          currency: 'EUR',
          timezone: 'UTC',
          hideZeroBalanceAccounts: false,
        },
      },
      expect.any(Object),
    )
  }, 10_000)

  it('establishes a clean General baseline after a successful save', () => {
    updateSettingsState.mutate.mockImplementation((_variables, options) => {
      options?.onSuccess?.({}, undefined, undefined)
    })
    renderSettingsPage()

    fireEvent.click(
      screen.getByRole('switch', { name: /hide zero balances on home/i }),
    )
    const saveButton = screen.getByRole('button', { name: /save changes/i })
    fireEvent.click(saveButton)

    expect((saveButton as HTMLButtonElement).disabled).toBe(true)
  })

  it('adopts newer server General settings while the form is clean', async () => {
    const { rerender } = renderSettingsPage()
    expect(
      screen.getByRole<HTMLInputElement>('radio', { name: /^Dark$/i }).checked,
    ).toBe(true)

    meState.data = {
      settings: {
        ...meState.data!.settings,
        appearance: { mode: 'dark', accent: '#b399cf' },
        currency: 'EUR',
        hideZeroBalanceAccounts: true,
      },
    }
    rerender(
      <MantineProvider>
        <SettingsPage
          onTabChange={mockFns.onTabChangeMock}
          {...validateSettingsSearch(
            Object.fromEntries(new URLSearchParams(window.location.search)),
          )}
        />
      </MantineProvider>,
    )

    await waitFor(() => {
      expect(
        screen.getByRole<HTMLInputElement>('radio', { name: /Dusty plum/i })
          .checked,
      ).toBe(true)
    })
    const hideZeroSwitch = screen.getByRole('switch', {
      name: /hide zero balances on home/i,
    })
    const currencyInput = screen.getByPlaceholderText('Select currency')
    const saveButton = screen.getByRole('button', { name: /save changes/i })
    if (
      !(hideZeroSwitch instanceof HTMLInputElement) ||
      !(currencyInput instanceof HTMLInputElement) ||
      !(saveButton instanceof HTMLButtonElement)
    ) {
      throw new Error('Expected native General settings controls')
    }
    expect(hideZeroSwitch.checked).toBe(true)
    expect(currencyInput.value).toMatch(/EUR/)
    expect(saveButton.disabled).toBe(true)
  })

  it('adopts a cached server update after a dirty draft is reverted', async () => {
    const { rerender } = renderSettingsPage()

    fireEvent.click(screen.getByPlaceholderText('Select currency'))
    fireEvent.click(screen.getByRole('option', { name: /EUR - Euro/i }))

    meState.data = {
      settings: {
        ...meState.data!.settings,
        appearance: { mode: 'dark', accent: '#b399cf' },
        currency: 'GBP',
        hideZeroBalanceAccounts: true,
      },
    }
    rerender(
      <MantineProvider>
        <SettingsPage
          onTabChange={mockFns.onTabChangeMock}
          {...validateSettingsSearch(
            Object.fromEntries(new URLSearchParams(window.location.search)),
          )}
        />
      </MantineProvider>,
    )

    expect(
      screen.getByRole<HTMLInputElement>('radio', { name: /^Dark$/i }).checked,
    ).toBe(true)
    const dirtyCurrencyInput = screen.getByPlaceholderText('Select currency')
    if (!(dirtyCurrencyInput instanceof HTMLInputElement)) {
      throw new Error('Expected a native currency input')
    }
    expect(dirtyCurrencyInput.value).toMatch(/EUR/)

    fireEvent.click(screen.getByPlaceholderText('Select currency'))
    fireEvent.click(screen.getByRole('option', { name: /USD - US Dollar/i }))

    await waitFor(() => {
      expect(
        screen.getByRole<HTMLInputElement>('radio', { name: /Dusty plum/i })
          .checked,
      ).toBe(true)
    })
    const currencyInput = screen.getByPlaceholderText('Select currency')
    const hideZeroSwitch = screen.getByRole('switch', {
      name: /hide zero balances on home/i,
    })
    const saveButton = screen.getByRole('button', {
      name: /save changes/i,
    })
    if (
      !(currencyInput instanceof HTMLInputElement) ||
      !(hideZeroSwitch instanceof HTMLInputElement) ||
      !(saveButton instanceof HTMLButtonElement)
    ) {
      throw new Error('Expected native General settings controls')
    }
    expect(currencyInput.value).toMatch(/GBP/)
    expect(hideZeroSwitch.checked).toBe(true)
    expect(saveButton.disabled).toBe(true)
  }, 10_000)

  it('saves the selected theme setting', () => {
    renderSettingsPage()

    localStorageState.setItem.mockClear()
    fireEvent.click(
      screen.getByRole<HTMLInputElement>('radio', { name: /Dusty plum/i }),
    )

    expect(localStorageState.setItem).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: /save changes/i }))

    expect(updateSettingsState.mutate).toHaveBeenCalledTimes(1)
    expect(updateSettingsState.mutate.mock.calls[0][0]).toEqual({
      data: {
        appearance: {
          mode: 'dark',
          accent: '#b399cf',
          accents: { light: '#83b59b', dark: '#b399cf', oled: '#83b59b' },
        },
        currency: 'USD',
        timezone: 'UTC',
        hideZeroBalanceAccounts: false,
      },
    })
  })

  it('saves Auto with independent Light and Dark accents and cancels back to confirmed choices', () => {
    renderSettingsPage()
    const click = (name: string) =>
      fireEvent.click(screen.getByRole('radio', { name }))
    click('Dusty plum')
    click('Light')
    click('Warm clay')
    click('Dark')
    expect(
      screen.getByRole<HTMLInputElement>('radio', { name: 'Dusty plum' })
        .checked,
    ).toBe(true)
    click('Auto')
    expect(
      screen.getByRole<HTMLInputElement>('radio', { name: 'Warm clay' })
        .checked,
    ).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }))
    expect(updateSettingsState.mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          appearance: {
            mode: 'auto',
            accent: '#ce9a7e',
            accents: { light: '#ce9a7e', dark: '#b399cf', oled: '#83b59b' },
          },
        }),
      }),
      expect.any(Object),
    )
    fireEvent.click(screen.getByRole('button', { name: /^Cancel$/ }))
    expect(
      screen.getByRole<HTMLInputElement>('radio', { name: 'Dark' }).checked,
    ).toBe(true)
    expect(
      screen.getByRole<HTMLInputElement>('radio', { name: 'Sage' }).checked,
    ).toBe(true)
  })

  it('saves the analysis Sankey setting immediately and invalidates user data', async () => {
    renderSettingsPage()

    fireEvent.click(screen.getByRole('tab', { name: /analysis/i }))
    fireEvent.click(
      screen.getByRole('switch', {
        name: /use sankey diagram on analysis/i,
      }),
    )

    await waitFor(() => {
      expect(updateAnalysisSankeyState.mutateAsync).toHaveBeenCalledWith({
        data: { analysisSankeyEnabled: true },
      })
    })
    expect(queryClientState.invalidateQueries).toHaveBeenCalledTimes(1)
  })

  it('initializes the analysis Sankey switch from user settings', async () => {
    meState.data = {
      settings: {
        ...meState.data!.settings,
        analysisSankeyEnabled: true,
      },
    }
    renderSettingsPage()

    fireEvent.click(screen.getByRole('tab', { name: /analysis/i }))
    const sankeySwitch = screen.getByRole('switch', {
      name: /use sankey diagram on analysis/i,
    })

    await waitFor(() => {
      expect((sankeySwitch as HTMLInputElement).checked).toBe(true)
    })
  })

  it('disables the analysis Sankey switch while its save is pending', () => {
    updateAnalysisSankeyState.isPending = true
    renderSettingsPage()

    fireEvent.click(screen.getByRole('tab', { name: /analysis/i }))

    const sankeySwitch = screen.getByRole('switch', {
      name: /use sankey diagram on analysis/i,
    })

    expect((sankeySwitch as HTMLInputElement).disabled).toBe(true)
  })

  it('rolls back the analysis Sankey switch when save fails', async () => {
    updateAnalysisSankeyState.mutateAsync.mockRejectedValue(
      new Error('Save failed'),
    )
    renderSettingsPage()

    fireEvent.click(screen.getByRole('tab', { name: /analysis/i }))
    const sankeySwitch = screen.getByRole('switch', {
      name: /use sankey diagram on analysis/i,
    })

    fireEvent.click(sankeySwitch)

    await screen.findByText('Failed to save Sankey diagram setting')
    expect((sankeySwitch as HTMLInputElement).checked).toBe(false)
  })

  it('enables notifications on the current device and refreshes user data', async () => {
    renderSettingsPage()

    fireEvent.click(screen.getByRole('tab', { name: /notifications/i }))
    fireEvent.click(
      screen.getByRole('switch', {
        name: /enable notifications on this device/i,
      }),
    )

    await waitFor(() => {
      expect(
        mockFns.enableCurrentDeviceNotificationsMock,
      ).toHaveBeenCalledTimes(1)
    })
    expect(queryClientState.invalidateQueries).toHaveBeenCalled()
  })

  it('defaults app icon badge on and saves an independent opt-out', async () => {
    renderSettingsPage()
    fireEvent.click(screen.getByRole('tab', { name: /notifications/i }))
    const control = screen.getByRole<HTMLInputElement>('switch', {
      name: /show app icon badge/i,
    })
    expect(control.checked).toBe(true)
    fireEvent.click(control)
    await waitFor(() => {
      expect(mockFns.updateNotificationsMutateAsyncMock).toHaveBeenCalledWith({
        data: { notifications: { appIconBadge: false } },
      })
    })
    expect(mockFns.disableCurrentDeviceNotificationsMock).not.toHaveBeenCalled()
    expect(queryClientState.invalidateQueries).toHaveBeenCalled()
  })
  it('updates the new uncategorized transactions notification preference', async () => {
    meState.data = {
      settings: {
        ...meState.data!.settings,
        notifications: {
          transactions: {
            newSyncedTransactions: false,
          },
          bankLinks: {
            needsAttention: true,
          },
        },
      },
    }
    renderSettingsPage()

    fireEvent.click(screen.getByRole('tab', { name: /notifications/i }))
    fireEvent.click(
      screen.getByRole('switch', { name: /new uncategorized transactions/i }),
    )

    await waitFor(() => {
      expect(mockFns.updateNotificationsMutateAsyncMock).toHaveBeenCalledWith({
        data: {
          notifications: { transactions: { newSyncedTransactions: true } },
        },
      })
    })
    expect(queryClientState.invalidateQueries).toHaveBeenCalled()
  })

  it('updates the bank connection needs attention notification preference', async () => {
    meState.data = {
      settings: {
        ...meState.data!.settings,
        notifications: {
          transactions: {
            newSyncedTransactions: true,
          },
          bankLinks: {
            needsAttention: false,
          },
        },
      },
    }
    renderSettingsPage()

    fireEvent.click(screen.getByRole('tab', { name: /notifications/i }))
    fireEvent.click(
      screen.getByRole('switch', {
        name: /bank connections need attention/i,
      }),
    )

    await waitFor(() => {
      expect(mockFns.updateNotificationsMutateAsyncMock).toHaveBeenCalledWith({
        data: { notifications: { bankLinks: { needsAttention: true } } },
      })
    })
    expect(queryClientState.invalidateQueries).toHaveBeenCalled()
  })

  it('keeps a failed notification preference editable and restores its confirmed value', async () => {
    mockFns.updateNotificationsMutateAsyncMock.mockRejectedValueOnce(
      new Error('Save failed'),
    )
    renderSettingsPage()
    fireEvent.click(screen.getByRole('tab', { name: /notifications/i }))
    const control = screen.getByRole<HTMLInputElement>('switch', {
      name: /new uncategorized transactions/i,
    })
    expect(control.checked).toBe(true)
    fireEvent.click(control)
    await screen.findByText('Failed to save notification preference')
    expect(control.checked).toBe(true)
    expect(control.disabled).toBe(false)
    fireEvent.click(control)
    await waitFor(() =>
      expect(mockFns.updateNotificationsMutateAsyncMock).toHaveBeenCalledTimes(
        2,
      ),
    )
  })

  it('shows unsupported notification state without breaking settings', async () => {
    mockFns.loadCurrentDeviceNotificationStateMock.mockResolvedValueOnce({
      supported: 'unsupported',
      subscribed: false,
    })
    renderSettingsPage()

    fireEvent.click(screen.getByRole('tab', { name: /notifications/i }))

    await screen.findByText('This browser does not support push notifications.')
    expect(
      screen
        .getByRole('switch', {
          name: /enable notifications on this device/i,
        })
        .hasAttribute('disabled'),
    ).toBe(true)
  })

  it('persists the selected theme after save succeeds', () => {
    updateSettingsState.mutate.mockImplementation((_variables, options) => {
      options?.onSuccess?.({}, undefined, undefined)
    })
    renderSettingsPage()

    localStorageState.setItem.mockClear()
    fireEvent.click(
      screen.getByRole<HTMLInputElement>('radio', { name: /^OLED$/i }),
    )
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }))

    expect(localStorageState.setItem).toHaveBeenCalledWith(
      'splice:appearance',
      encodeAppearance({
        mode: 'oled',
        accent: '#83b59b',
        accents: { light: '#83b59b', dark: '#83b59b', oled: '#83b59b' },
      }),
    )
  })

  it('reverts the theme preview when save fails', () => {
    const dispatchEventSpy = vi.spyOn(window, 'dispatchEvent')
    updateSettingsState.mutate.mockImplementation((_variables, options) => {
      options?.onError?.(new Error('Save failed'), undefined, undefined)
    })
    renderSettingsPage()

    dispatchEventSpy.mockClear()
    localStorageState.setItem.mockClear()
    fireEvent.click(
      screen.getByRole<HTMLInputElement>('radio', { name: /Dusty plum/i }),
    )
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }))

    expect(localStorageState.setItem).not.toHaveBeenCalled()
    expect(
      dispatchEventSpy.mock.calls
        .map(([event]) => event)
        .filter(
          (
            event,
          ): event is CustomEvent<{ mode: string; accent: string | null }> =>
            event instanceof CustomEvent,
        )
        .map((event) => event.detail),
    ).toEqual([
      {
        mode: 'dark',
        accent: '#b399cf',
        accents: { light: '#83b59b', dark: '#b399cf', oled: '#83b59b' },
      },
      { mode: 'dark', accent: '#83b59b' },
    ])
  })
})

it('renders saved General preferences before effects run', () => {
  mockFns.useUserControllerMeMock.mockReturnValue({
    data: {
      id: 'user',
      settings: {
        appearance: { mode: 'light', accent: '#83b59b' },
        currency: 'CAD',
        timezone: 'America/Toronto',
        hideZeroBalanceAccounts: true,
      },
    },
    isLoading: false,
  })
  const html = renderToString(
    <MantineProvider>
      <SettingsPage />
    </MantineProvider>,
  )
  const document = new DOMParser().parseFromString(html, 'text/html')
  expect(
    document.querySelector('input[name="currency"]')?.getAttribute('value') ??
      html,
  ).toContain('CAD')
  expect(html).toContain('America/Toronto')
  const selected = document.querySelector('input[type="radio"][value="light"]')
  expect(selected?.hasAttribute('checked')).toBe(true)
})
