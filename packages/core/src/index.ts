export {
  BROWSER_CAPABILITIES,
  DESKTOP_CAPABILITIES,
  desktopCapabilities,
  hasCapability,
  initCapabilities,
  type Capability,
} from './capabilities';
export { ApiError, apiDelete, apiGet, apiPost, apiPut } from './api';
export { CopyableLink, CopyableValue } from './CopyableLink';
/** The shared icon set. Drawn vectors inheriting `currentColor` — the
 *  alternative every pane reached for was a native emoji. */
export {
  IconAlert,
  IconArrowUp,
  IconCheck,
  IconChevron,
  IconClock,
  IconClose,
  IconComment,
  IconDot,
  IconExternal,
  IconImport,
  IconList,
  IconMusic,
  IconPause,
  IconPlay,
  IconPlus,
  IconRadio,
  IconRepeat,
  IconRetry,
  IconSearch,
  IconSend,
  IconShuffle,
  IconSkipNext,
  IconSkipPrev,
  IconSplit,
  IconTrash,
  IconVolume,
  NAMED_GLYPHS,
} from './glyphs';
/** The shared list-row design system. See DataList.tsx — modules compose rows
 * from these rather than styling their own, so "a record with a verdict and
 * some figures" looks the same everywhere it appears. */
export {
  DataList,
  DataRow,
  PickRow,
  RollingNumber,
  RowMark,
  STAGGER_CAP,
  staggerIndex,
  type DataRowProps,
  type RowKind,
} from './DataList';
/** The shared control primitives — button, chip, pane header, empty state,
 * labelled field. See Primitives.tsx: the layer between the design tokens and a
 * pane, so the things AROUND a list look as consistent as the list does. */
export {
  Button,
  Chip,
  EmptyState,
  Field,
  PaneHeader,
  type ButtonIntent,
  type ButtonProps,
} from './Primitives';
/** The shared card primitive — one item in a feed you configure and act on
 * (a registry entry, a plugin, a downloadable model). See ResourceCard.tsx: a
 * `DataRow` is a record you read, a card is a small form you fill in. */
export {
  Caption,
  CodeChip,
  ControlBar,
  ControlRow,
  ResourceCard,
  ResourceCardList,
  Stack,
  type CardTag,
  type ResourceCardProps,
} from './ResourceCard';
export { desktopBridge, desktopInvoke, type DesktopBridge } from './desktop';
export {
  installExternalLinkBridge,
  isDesktopShell,
  notifyExternalOpenFailed,
  onExternalOpenFailed,
  openExternal,
  openPath,
} from './external';
export {
  Avatar3D,
  DEFAULT_AVATAR_MOOD,
  DEFAULT_AVATAR_MOODS,
  type AvatarMoodMap,
} from './Avatar3D';
export {
  apiUrl,
  getBackendOrigin,
  getWsOrigin,
  initBackendOrigin,
  initWsOrigin,
  wsUrl,
} from './origin';
export {
  hubAccount,
  isHosted,
  probeHub,
  reportActivity,
  signOutHub,
  startActivityReporter,
  waitForInstance,
  type HubAccount,
  type HubProbe,
} from './hosted';
export { GITHUB_MARK, GOOGLE_MARK } from './provider-marks';
export {
  setWindowControl,
  windowControl,
  type BrowserCdpEvent,
  type BrowserWebviewEvent,
  type ResizeEdge,
  type WebviewBounds,
  type WindowControl,
} from './window';
export {
  isAppFullscreen,
  setAppFullscreen,
  subscribeFullscreen,
  toggleAppFullscreen,
} from './fullscreen';
export {
  canZoom,
  currentZoom,
  installZoom,
  resetZoom,
  setZoom,
  subscribeZoom,
  zoomIn,
  zoomOut,
  ZOOM_LEVELS,
} from './zoom';
export {
  loadPlugins,
  pluginLoadErrors,
  type InstalledPlugin,
  type InstalledPluginList,
  type PluginLoadError,
} from './plugins/loader';
export {
  createWorkspace,
  deleteWorkspace,
  getWorkspaces,
  saveWorkspace,
  setActiveWorkspace,
  type SerializedLayout,
  type Workspace,
  type WorkspacesState,
} from './workspace';
export {
  onSocketClose,
  onSocketOpen,
  sendChannel,
  setWsPath,
  subscribeChannel,
  type WsMessage,
} from './ws';
// The frame layout engine (packages/ui renders it; modules go through the
// registry / controller, never the store directly).
export { layoutStore } from './layout/store';
/** For hosts that render a view outside the frame (desktop board tiles) and so
 *  own the close of whatever it acquired through `usePaneSession`. */
export { closePaneSession, paneSessionKey } from './layout/pane-lifetime';
/** Recently opened panes — the Start menu's Recent band. */
export { MAX_RECENTS, recentViewIds, subscribeRecents } from './layout/recents';
export type { LayoutAction } from './layout/actions';
export { findAreaAnywhere, findPaneAnywhere, listPanes, visiblePanes } from './layout/model';
export { computeWorkbench, dockExtent, areaAt } from './layout/dock/geometry';
export type { Surface, WorkbenchLayout } from './layout/dock/geometry';
export { resolveDrop, dropToPlace } from './layout/dock/drop';
export type { DropTarget, DropZone } from './layout/dock/drop';
export { DEFAULT_DOCK_SIZES, MIN_DOCK_SIZE, isPaneShowing } from './layout/dock/frame';
export { MIN_FRACTION } from './layout/dock/tree';
export { ARRANGE_STYLES } from './layout/dock/arrange';
export type { ArrangeStyle } from './layout/dock/arrange';
export { DOCK_SIDES } from './layout/dock/types';
export type {
  AreaHost,
  DockFrame,
  DockLocation,
  DockSide,
  DockState,
  LayoutNode,
  PlaceTarget,
  PopoutBounds,
  PopoutState,
  SplitNode,
  SplitSide,
} from './layout/dock/types';
export { resolveViewIcon, taskbarEntries } from './layout/taskbar';
export type { TaskbarEntry, TaskbarState } from './layout/taskbar';
export { DEFAULT_BACKDROP } from './layout/types';
export {
  DEFAULT_HOME_UNDERLAY,
  HOME_BACKDROP_ID,
  homeUnderlayId,
  isHomeCollapsed,
  resolveHomeUnderlay,
  setHomeCollapsed,
  setHomeUnderlay,
  toggleHomeCollapsed,
} from './layout/home-surface';
export type { HomeSurfaceParams } from './layout/home-surface';
export {
  parseSpotlightQuery,
  spotlightResults,
  type SpotlightAction,
  type SpotlightItem,
  type SpotlightKind,
} from './spotlight';
export {
  KEYMAP_PRESET_KEY,
  KEYMAP_PRESETS,
  presetBindings,
  type KeymapPreset,
} from './keymap/presets';
export { matchCommands, minibuffer, resolveCommand } from './minibuffer';
export type { MinibufferState } from './minibuffer';
export type {
  AreaNode,
  BackdropRef,
  FrameState,
  LayoutStoreState,
  LocatedPane,
  NavDirection,
  PaneLocation,
  PaneState,
  RegionState,
} from './layout/types';
export {
  activeSectionOf,
  closePaneGuarded,
  collapseRegion,
  focusedPane,
  focusedViewId,
  focusInstance,
  focusPaneDom,
  isPresenting,
  presentFocusedPane,
  presentPane,
  installFrameController,
  openDocument,
  openPane as openFramePane,
  paneDisplayTitle,
  readPaneAgentContext,
  regionAt,
  regionDisplay,
  regionsFor,
  resolveView,
  revealRegionView,
  revealSection,
  roleOf,
  sectionsOf,
  activateTaskbarEntry,
  cycleGroups,
  defaultDockOf,
  focusDirection,
  focusGroup,
  movePaneTo,
  placeFor,
  requestPaneAttention,
  setBackdrop,
  setWorkbenchMeasurer,
  splitFocused,
  tearOffPane,
  toggleDock,
  toggleMaximizedGroup,
  workbenchSurface,
  setPaneSection,
  setRegionView,
  toggleRegion,
  toggleRegionView,
  VIEW_ALIASES,
  canPopOut,
  dockPopoutBack,
  popOutPane,
} from './layout/controller';
export {
  PaneWindowContext,
  allDocuments,
  focusedDocument,
  popoutWindow,
  registerPopoutWindow,
  usePanePopoutId,
  usePaneWindow,
  windowOf,
  type PaneWindow,
} from './layout/pane-window';
export {
  forwardPointerEvents,
  installCrossWindowObservers,
  rehomeObservers,
} from './layout/cross-window';
export {
  anyPaneDirty,
  isPaneDirty,
  registerCloseGuard,
  runCloseGuard,
  setPaneDirty,
  type CloseGuard,
} from './layout/close-guards';
export {
  usePaneSection,
  sectionOfInstance,
  SectionScopeContext,
  type PaneSections,
} from './layout/use-sections';
export { lastPlacement, rememberPlacement, PANE_PLACEMENT_KEY } from './layout/pane-placement';
export type { PanePlacement } from './layout/pane-placement';
export * as framePersistence from './layout/persistence';
export { DESKTOP_WORKSPACE } from './layout/persistence';
export {
  useWorkspaces,
  workspaceStore,
  type WorkspaceSnapshot,
  type WorkspaceSummary,
} from './workspace-store';
export {
  hasAgentContext,
  PaneInstanceContext,
  readAgentContext,
  SectionInstanceContext,
  sectionsWithAgentContext,
  useAgentContext,
} from './agent-context';
export { backendHealth, type BackendHealth } from './health';
export { bootFailed, bootReady, bootStep, bootStore, type BootPhase, type BootState } from './boot';
export { PaneParamsContext, usePaneParams, type PaneParams } from './panes';
export { recordClientIo, telemetryStore, type IoEvent, type IoSource } from './telemetry';
export {
  getSetting,
  isSettingOverridden,
  loadSettings,
  setSettingsBackend,
  resetSetting,
  setSetting,
  settingsStore,
  useSetting,
  type SettingValue,
} from './settings';
export {
  applyTheme,
  currentThemeId,
  DEFAULT_THEME,
  initTheme,
  isKnownTheme,
  readThemeTokens,
  THEME_SETTING_KEY,
  THEMES,
  useThemeId,
  type ThemeDecl,
} from './theme';
export {
  applyGraphicsQuality,
  currentGraphicsQuality,
  detectDefaultGraphicsQuality,
  GRAPHICS_QUALITIES,
  GRAPHICS_QUALITY_SETTING_KEY,
  initGraphicsQuality,
  isKnownGraphicsQuality,
  useGraphicsQuality,
  type GraphicsQuality,
} from './graphics';
export { clampSize, getSplitSize, setSplitSize } from './split-sizes';
export { lazyPane } from './lazy-pane';
export * from './module-packages';
export { defineModule, type ModuleContext, type ModuleDefinition } from './module-def';
export {
  registry,
  type AgentCommandDecl,
  type AgentContextSnapshot,
  type AgentToolDecl,
  type BackdropDecl,
  type CommandDecl,
  type JSONSchema,
  type KeybindingDecl,
  type PaneCaptureDecl,
  type PaneCategory,
  type PaneRole,
  PANE_CATEGORY_LABELS,
  type RegionPosition,
  type RegionViewDecl,
  type SectionDecl,
  type LayoutController,
  type ModuleManifest,
  type OpenPaneInfo,
  type OpenPaneOptions,
  type PanelDecl,
  type SettingDecl,
  type SettingType,
  type ShellView,
  type UseAgentContext,
  type WidgetDecl,
} from './registry';
export {
  beginConnect,
  disconnectConnector,
  listConnectors,
  pollConnect,
  pollUntilDone,
  submitConnect,
  type Connector,
  type ConnectorAccount,
  type ConnectorField,
  type ConnectorKind,
  type ConnectorScope,
  type ConnectStep,
} from './connectors/api';
export {
  connectorById,
  connectorsStore,
  onConnectRequested,
  refreshConnectors,
  requestConnect,
  type ConnectorsState,
} from './connectors/store';
export { useConnector, useConnectors } from './connectors/useConnectors';
export { ConnectionGate } from './connectors/ConnectionGate';
export { accountStore, refreshAccount, type AccountState } from './account-store';
export { useAccount } from './useAccount';
export { SignInCard } from './SignInCard';
export { HubLogin } from './HubLogin';
export { AccountGate } from './AccountGate';
export { dashboardModule } from './modules/dashboard';
export { scratchModule } from './modules/scratch';
export { mcpModule } from './modules/mcp';
export { skillsModule } from './modules/skills';
export { browserModule } from './modules/browser';
// Native overlays (the browser's child webview) composite ABOVE the HTML layer, so
// any full-window UI must claim suppression while it is up or it renders underneath.
export {
  suppressNativeOverlays,
  nativeOverlaysSuppressed,
  subscribeNativeOverlaySuppression,
} from './modules/browser/overlay';
export { databaseModule } from './modules/database';
export { musicModule, initMusic } from './modules/music';
export { audioModule, initAudio } from './modules/audio';
export { libraryModule } from './modules/library';
export { docviewerModule } from './modules/docviewer';
export { kbModule } from './modules/kb';
export { recordsModule } from './modules/records';
// Started at boot, not on pane mount: a proposal that arrives while you are looking
// at something else is the normal case for an unattended extraction.
export { initRecordsWatch } from './modules/records/store';
export { researchModule } from './modules/research';
export { searchModule } from './modules/search';
export { docsModule } from './modules/docs';
export {
  DEFAULT_DOC_SOURCES,
  DOC_SOURCE_IDS,
  enabledDocSources,
  lookupDocs,
  parseDocSources,
  setLspDocResolver,
  type DocEntry,
  type DocLookupRequest,
  type DocLookupResult,
  type DocSourceId,
} from './docs/chain';
export { renderMarkdown as renderDocMarkdown } from './docs/markdown';
export { trainingModule } from './modules/training';
export { datasetsModule } from './modules/datasets';
export { localtrackModule } from './modules/localtrack';
export { notebookModule } from './modules/notebook';
export { scriveModule } from './modules/scrive';
export { initWebmlRelay, webmlModule } from './modules/webml';
export { useEngineState } from './modules/webml/engine';
export { visualizerModule } from './modules/visualizer';
export { flowModule } from './modules/flow';
export { gamesModule } from './modules/games';
export { codeModule, SymbolSearchModal } from './modules/code';
export { gitModule } from './modules/git';
export { githubModule } from './modules/github';
export {
  editorModule,
  getActiveBufferSource,
  loadSource,
  openBuffer,
  saveSource,
  sourceTitle,
  type LoadedSource,
} from './modules/editor';
export { filesModule } from './modules/files';
export { terminalModule, openTerminal, runCommand as runTerminalCommand } from './modules/terminal';
export { ideModule, openInWorkbench, workbenchInstanceId, WORKBENCH_VIEW } from './modules/ide';
export { replModule } from './modules/repl';
export {
  clubhouseModule,
  completeClubhouseAuth,
  disconnectClubhouse,
  getClubhouseStatus,
  startClubhouseAuth,
  type ClubhouseStatus,
} from './modules/clubhouse';
export { hardwareModule } from './modules/hardware';
export {
  getPaths,
  storageModule,
  type RootSource,
  type StoragePaths,
  type StorageRoot,
} from './modules/storage';
export {
  installUpdate,
  startAutoUpdateChecks,
  updatesModule,
  type AutoUpdatePolicy,
  type UpdateInfo,
} from './modules/updates';
export { hostedModule } from './modules/hosted';
export { interpretabilityModule } from './modules/interpretability';
export { interpretabilityStore } from './modules/interpretability/store';
export { interpSuiteModule, suiteBodyView } from './modules/interp';
export {
  SUITE_SECTIONS,
  SUITE_VIEW,
  whenSuiteSection,
  type SuiteSection,
} from './modules/interp/ids';
export {
  SUITE_GROUPS,
  SUITE_TOOLS,
  toolForSection,
  type SuiteGroup,
  type SuiteTool,
} from './modules/interp/tools';
export {
  closeSuiteTab,
  isSuiteSection,
  NATURAL_COMPANIONS,
  openSuiteTab,
  parseStageState,
  splitSuiteWith,
  swapSuiteSplit,
} from './modules/interp/stage';
export { evalsModule } from './modules/evals';
export { trajectoriesModule } from './modules/trajectories';
export { agentpediaModule } from './modules/agentpedia';
export { labModule } from './modules/lab';
export { discoverModule, openDiscover } from './modules/discover';
export { llamacppModule } from './modules/llamacpp';
export { getLlamaStatus, type LlamaStatus } from './modules/llamacpp/api';
export { observabilityModule } from './modules/observability';
export { marketplaceModule } from './modules/marketplace';
export { settingsModule } from './modules/settings';
export { initKeymapPreset, keymapModule } from './modules/keymap';
export {
  hassaultModule,
  lobbyVoice,
  listMaps,
  getMapCubes,
  getMapInfo,
  formatBytes,
  DEFAULT_CONTROLS,
  keyLabel,
  type MapSummary,
  type MapInfo,
  ArmoryMarketplace,
  type ArmoryMarketplaceProps,
  routeAccountToGameServer,
} from './modules/hassault';
export {
  shareModule,
  initShare,
  getShareSnapshot,
  subscribeShare,
  type GrantLevel,
  type Participant,
  type ShareSession,
} from './modules/share';
export {
  socialModule,
  initSocial,
  getRoster,
  getSocialState,
  subscribeSocial,
  addFriend,
  type Friend,
  type DeviceInfo,
  type SelfProfile,
  type RosterSnapshot,
} from './modules/social';
export {
  notificationsModule,
  initNotifications,
  getNotifications,
  subscribeNotifications,
  unreadCount,
  markAllRead,
  dismissNotification,
  retractNotification,
  registerNotificationAction,
  canNotifyDesktop,
  desktopPermission,
  ensureDesktopPermission,
  showDesktopNotification,
  type NotificationAction,
  type NotificationItem,
  type PermissionState,
} from './modules/notifications';
export {
  briefingModule,
  BRIEFING_IN_SPOTLIGHT_KEY,
  BRIEFING_FRESH_MS,
  arxivAbsUrl,
  arxivPdfUrl,
  hfPaperUrl,
  saveBriefingPaper,
  getBriefing,
  loadBriefing,
  subscribeBriefing,
  useBriefing,
  type BriefingPaper,
  type BriefingSection,
  type BriefingState,
  type BriefingStory,
} from './modules/briefing';
export { explorerModule } from './modules/explorer';
export { peopleModule } from './modules/people';
export {
  networkModule,
  initNetwork,
  initLobby,
  getPeers,
  createInvite,
  redeemInvite,
  subscribeCollab,
  collabJoin,
  collabLeave,
  collabOp,
  collabShare,
  collabUnshare,
  type CollabUpdate,
  type PeerInfo,
  type NodeIdentity,
  type PeersSnapshot,
  type InviteResponse,
} from './modules/network';
export {
  commonsModule,
  initCommons,
  getCommonsState,
  subscribeCommons,
  commonsConnect,
  commonsSearch,
  commonsRefresh,
  commonsPublish,
  commonsRequest,
  commonsRespond,
  commonsBlock,
  commonsUnblock,
  commonsVouch,
  commonsReport,
  commonsSetProfile,
  type CommonsProfile,
  type CommonsCandidate,
  type CommonsRequest,
  type CommonsState,
} from './modules/commons';
export {
  agentModule,
  askAgent,
  DEFAULT_AGENT_MODEL,
  DEFAULT_VLLM_MODEL,
  getAgentStatus,
  initAgentManifestSync,
  initAgentRelay,
  initApprovalListener,
  deleteProviderKey,
  pullAgentModel,
  respondApproval,
  saveAgentConfig,
  saveProviderKey,
  serializeManifest,
  spawnVllm,
  stopVllm,
  streamAgentChat,
  useApprovals,
  type AgentCallbacks,
  type AgentStatus,
  type ApprovalDecision,
  type DetectedProvider,
  type PendingApproval,
  type PullProgress,
  type SerializedTool,
  type VllmStatus,
} from './modules/agent';
export { openChatSession } from './modules/agent/openSession';
export { OrchestratorSidePanel } from './modules/agent/OrchestratorSidePanel';
export { ModelCombobox } from './modules/agent/ModelCombobox';
export { matchesModelQuery } from './modules/agent/model-filter';
export { executeTool } from './modules/agent/tool-exec';
export * from './keymap';
export {
  getLocus,
  setLocus,
  subscribeLocus,
  useLocus,
  type Locus,
  type LocusPosition,
  type LocusRange,
} from './locus';
export {
  clearModelLocus,
  getModelLocus,
  setModelLocus,
  subscribeModelLocus,
  useModelLocus,
  type ModelLocus,
} from './model-locus';
export {
  getInterpDockAskHandler,
  getInterpStageHandler,
  interpDockStore,
  registerInterpDockAskHandler,
  registerInterpStageHandler,
  setInterpDockState,
  useInterpDock,
  type InterpDockAskHandler,
  type InterpDockState,
  type InterpStageHandler,
  type InterpStageMove,
} from './interp-dock';
export { toastsStore, type Toast } from './toasts';
export { closeTransientChrome, hasTransientChrome, registerTransient } from './transient';
export {
  placeLayer,
  type Align,
  type Placement,
  type PlacementRequest,
  type Rect,
  type Side,
  type Viewport,
} from './overlay/placement';
export {
  addContextMenuProvider,
  closeContextMenu,
  contextMenuStore,
  itemsForTarget,
  openContextMenu,
  resetContextMenuProviders,
  type ContextMenuItem,
  type ContextMenuProvider,
  type ContextTarget,
  type OpenContextMenu,
} from './overlay/context-menu';
export {
  dialogs,
  dialogsStore,
  type ActiveDialog,
  type ChoiceButton,
  type ChoiceOptions,
  type ConfirmOptions,
  type PromptOptions,
} from './dialogs';
