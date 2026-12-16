package dev.chronoweave.wear.ui

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.net.Uri
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.wear.ambient.AmbientLifecycleObserver
import androidx.wear.compose.foundation.pager.HorizontalPager
import androidx.wear.compose.foundation.pager.rememberPagerState
import androidx.wear.compose.material3.AnimatedPage
import androidx.wear.compose.material3.AppScaffold
import androidx.wear.compose.material3.ButtonDefaults
import androidx.wear.compose.material3.CompactButton
import androidx.wear.compose.material3.HorizontalPagerScaffold
import androidx.wear.compose.material3.MaterialTheme
import androidx.wear.compose.material3.PagerScaffoldDefaults
import androidx.wear.compose.material3.Text
import androidx.wear.compose.material3.TimeText
import androidx.wear.compose.navigation.SwipeDismissableNavHost
import androidx.navigation.NavType
import androidx.navigation.navArgument
import androidx.wear.compose.navigation.composable
import androidx.wear.compose.navigation.rememberSwipeDismissableNavController
import dev.chronoweave.wear.R
import dev.chronoweave.wear.data.DraftKind
import dev.chronoweave.wear.graph
import dev.chronoweave.wear.ui.components.AmbientScreen
import dev.chronoweave.wear.ui.components.AmbientUi
import dev.chronoweave.wear.ui.components.LocalAmbient
import dev.chronoweave.wear.ui.components.LocalNowState
import dev.chronoweave.wear.ui.components.rememberChronoHaptics
import dev.chronoweave.wear.ui.components.rememberNowState
import dev.chronoweave.wear.ui.deck.DeckScreen
import dev.chronoweave.wear.ui.deck.LARGE_TYPE_SCALE
import dev.chronoweave.wear.ui.detail.ClassifyDoor
import dev.chronoweave.wear.ui.detail.TimerDetailScreen
import dev.chronoweave.wear.ui.dial.RadialDialScreen
import dev.chronoweave.wear.ui.dial.SelectorKind
import dev.chronoweave.wear.ui.more.MoreScreen
import dev.chronoweave.wear.ui.text.TextEntryScreen
import dev.chronoweave.wear.ui.timeline.DayThreadScreen
import dev.chronoweave.wear.ui.goals.GoalsDialScreen
import dev.chronoweave.wear.ui.newentry.NewEntryScreen
import dev.chronoweave.wear.ui.newentry.ProjectPickerScreen
import dev.chronoweave.wear.ui.newentry.TagPickerScreen
import dev.chronoweave.wear.ui.settings.PairingSettingsScreen
import dev.chronoweave.wear.ui.pomodoro.PomodoroScreen
import dev.chronoweave.wear.ui.theme.ChronoShapes
import dev.chronoweave.wear.ui.theme.ChronoTheme
import dev.chronoweave.wear.ui.theme.ProvideChronoAccent
import dev.chronoweave.wear.ui.theme.ChronoType
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {

    private val vm: MainViewModel by viewModels()
    private val ambient = mutableStateOf(AmbientUi())
    private val pendingDeepLink = mutableStateOf<DeepLinks.Request?>(null)

    private val ambientObserver = AmbientLifecycleObserver(
        this,
        object : AmbientLifecycleObserver.AmbientLifecycleCallback {
            override fun onEnterAmbient(ambientDetails: AmbientLifecycleObserver.AmbientDetails) {
                ambient.value = AmbientUi(
                    isAmbient = true,
                    burnInProtection = ambientDetails.burnInProtectionRequired,
                    lowBit = ambientDetails.deviceHasLowBitAmbient,
                    updateEpochMs = System.currentTimeMillis(),
                )
            }

            override fun onUpdateAmbient() { // once a minute, system driven
                ambient.value = ambient.value.copy(updateEpochMs = System.currentTimeMillis())
            }

            override fun onExitAmbient() {
                ambient.value = AmbientUi()
            }
        },
    )

    // Granted: publish the Ongoing Activity right away so the watch-face bubble appears without a restart (the
    // service may already run with a notification the system dropped while the permission was missing).
    private val notificationPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) {
            val surfaces = applicationContext.graph.surfaces
            vm.state.value?.let { state ->
                surfaces.invalidateOngoing()
                surfaces.refresh(state)
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        lifecycle.addObserver(ambientObserver)
        pendingDeepLink.value = DeepLinks.parse(intent)
        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS) // Ongoing Activity chip
        }
        setContent {
            ChronoTheme {
                CompositionLocalProvider(LocalAmbient provides ambient.value) {
                    ChronoApp(vm, pendingDeepLink.value) { pendingDeepLink.value = null }
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        pendingDeepLink.value = DeepLinks.parse(intent)
    }

    override fun onResume() {
        super.onResume()
        val graph = applicationContext.graph
        graph.sync.syncOnOpen() // app open = one sync (throttled), never a loop
        graph.appScope.launch { graph.pomodoro.checkDue() } // a phase may have ended while the app was closed
        vm.state.value?.let(graph.surfaces::refresh) // re-establish Ongoing Activity after process death / reboot
    }
}

private object Routes {
    const val DECK = "deck"
    const val DETAIL = "detail/{id}?adjust={adjust}"
    /** Radial selector: favorites / projects / tags, to start, or to classify the clock [id] when it is given. */
    const val DIAL = "dial/{kind}?assign={assign}"
    const val TEXT = "text/{kind}/{id}"
    const val MORE = "more"
    const val GOALS = "goals"
    const val SETTINGS = "settings"
    const val POMODORO = "pomodoro"
    const val NEW_ENTRY = "new_entry"
    const val PICK_PROJECT = "pick_project"
    const val PICK_TAG = "pick_tag"
    fun detail(id: String, adjust: Boolean = false) = "detail/${Uri.encode(id)}?adjust=$adjust"
    fun dial(kind: SelectorKind, assign: String? = null) = "dial/${kind.route}" + (assign?.let { "?assign=${Uri.encode(it)}" } ?: "")
    fun text(kind: DraftKind, id: String) = "text/${kind.name}/${Uri.encode(id)}"
}

@Composable
private fun ChronoApp(vm: MainViewModel, deepLink: DeepLinks.Request?, onDeepLinkConsumed: () -> Unit) {
    val state by vm.state.collectAsStateWithLifecycle()
    val ambient = LocalAmbient.current
    val nav = rememberSwipeDismissableNavController()

    // One shared tick holder: provided as a State<Long> via LocalNowState so ChronoApp, NavHost,
    // HorizontalPager, DeckScreen, TransformingLazyColumn and TimerRow containers NEVER recompose on 1s ticks.
    val nowState = rememberNowState(ticking = state?.hasRunning == true || state?.pomodoro?.phase?.isBreak == true)

    LaunchedEffect(deepLink, state != null) {
        val req = deepLink ?: return@LaunchedEffect
        if (state == null) return@LaunchedEffect
        when (val target = vm.handleDeepLink(req)) {
            NavTarget.Deck -> nav.popBackStack(Routes.DECK, inclusive = false)
            NavTarget.Goals -> nav.navigate(Routes.GOALS) { launchSingleTop = true }
            is NavTarget.Detail -> nav.navigate(Routes.detail(target.timerId)) { launchSingleTop = true }
        }
        onDeepLinkConsumed()
    }

    // Destination lambdas are kept by the nav graph and do not see later values of captured locals, so state is
    // read through a State holder inside each destination while callbacks stay stably remembered.
    val stateRef = rememberUpdatedState(state)
    val onOpenDetail = remember(vm, nav) { { id: String -> vm.select(id); nav.navigate(Routes.detail(id)) } }
    val onRewind = remember(vm, nav) { { id: String -> vm.select(id); nav.navigate(Routes.detail(id, adjust = true)) } }
    val onOpenSelector = remember(nav) { { kind: SelectorKind -> nav.navigate(Routes.dial(kind)) { launchSingleTop = true } } }
    val onOpenMore = remember(nav) { { nav.navigate(Routes.MORE) { launchSingleTop = true } } }
    val onToDeck = remember(nav) { { nav.popBackStack(Routes.DECK, inclusive = false); Unit } }
    val onOpenNewEntry = remember(nav) { { nav.navigate(Routes.NEW_ENTRY) { launchSingleTop = true } } }
    val onOpenGoals = remember(nav) { { nav.navigate(Routes.GOALS) } }
    val onOpenSettings = remember(nav) { { nav.navigate(Routes.SETTINGS) } }
    val onStartDefault = remember(vm) { { activityId: String -> vm.start(activityId); Unit } }
    val onStartFree = remember(vm) { { vm.startFree(); Unit } }
    val onToggle = remember(vm) { { id: String -> vm.toggle(id); Unit } }
    val onSelect = remember(vm) { { id: String -> vm.select(id); Unit } }
    val onAdjust = remember(vm) { { tid: String, delta: Long -> vm.adjust(tid, delta); Unit } }
    val onGraceEnd = remember(vm) { { g: dev.chronoweave.wear.data.StartGrace -> vm.clearStartGrace(g) } }
    val onBookmark = remember(vm) { { tid: String, done: (Boolean) -> Unit -> vm.bookmark(tid, done); Unit } }
    val onPomoStart = remember(vm) { { activityId: String?, preset: dev.chronoweave.wear.data.PomodoroPreset -> vm.pomodoroStart(activityId, preset); Unit } }
    val onPomoTogglePause = remember(vm) { { vm.pomodoroTogglePause(); Unit } }
    val onPomoStartBreak = remember(vm) { { vm.pomodoroStartBreak(); Unit } }
    val onPomoSkip = remember(vm) { { vm.pomodoroSkip(); Unit } }
    val onPomoStop = remember(vm) { { vm.pomodoroStop(); Unit } }
    val onPomoCheckDue = remember(vm) { { vm.pomodoroCheckDue(); Unit } }
    val onPomoRefresh = remember(vm) { { vm.pomodoroRefresh(); Unit } }
    val onPomoReset = remember(vm) { { vm.pomodoroReset(); Unit } }

    CompositionLocalProvider(LocalNowState provides nowState) {
    ProvideChronoAccent(state?.accentDarkHex) {
    AppScaffold(timeText = { if (!ambient.isAmbient) TimeText() }) {
        if (state != null) {
            SwipeDismissableNavHost(navController = nav, startDestination = Routes.DECK) {
                composable(Routes.DECK) {
                    // Home pager, one dial and three readings: Page 0 = the living chronograph (Deck), Page 1 = the
                    // horological Pomodoro, Page 2 = «El hilo del día». Swiping back to page 0 never dismisses the app.
                    val pagerState = rememberPagerState(initialPage = 0) { 3 }
                    val scope = rememberCoroutineScope()
                    val haptics = rememberChronoHaptics()
                    val onOpenPomodoro = remember(scope, pagerState) { { scope.launch { pagerState.animateScrollToPage(1) }; Unit } }
                    LaunchedEffect(pagerState) {
                        snapshotFlow { pagerState.settledPage }
                            .distinctUntilChanged()
                            .drop(1)
                            .collect { haptics.tick() }
                    }
                    HorizontalPagerScaffold(pagerState = pagerState) {
                        HorizontalPager(
                            state = pagerState,
                            beyondViewportPageCount = 0,
                            key = { it },
                            flingBehavior = PagerScaffoldDefaults.snapWithSpringFlingBehavior(state = pagerState),
                            modifier = Modifier.fillMaxSize(),
                        ) { page ->
                            val s = stateRef.value ?: return@HorizontalPager
                            AnimatedPage(pageIndex = page, pagerState = pagerState) {
                                when (page) {
                                    0 -> {
                                        val startGrace by vm.startGrace.collectAsStateWithLifecycle()
                                        DeckScreen(
                                            state = s,
                                            onOpenDetail = onOpenDetail,
                                            onToggle = onToggle,
                                            onStart = onStartDefault,
                                            onStartFree = onStartFree,
                                            onSelect = onSelect,
                                            onOpenNewEntry = onOpenNewEntry,
                                            onOpenGoals = onOpenGoals,
                                            onOpenSettings = onOpenSettings,
                                            onOpenPomodoro = onOpenPomodoro,
                                            onOpenFavorites = { onOpenSelector(SelectorKind.FAVORITES) },
                                            onOpenProjects = { onOpenSelector(SelectorKind.PROJECTS) },
                                            onOpenTags = { onOpenSelector(SelectorKind.TAGS) },
                                            onOpenMore = onOpenMore,
                                            onRewind = onRewind,
                                            startGrace = startGrace,
                                            isActivePage = pagerState.currentPage == 0,
                                            onAdjust = onAdjust,
                                            onGraceEnd = onGraceEnd,
                                            onBookmark = onBookmark,
                                        )
                                    }
                                    1 -> PomodoroScreen(
                                        state = s,
                                        isActivePage = pagerState.currentPage == 1,
                                        onStart = onPomoStart,
                                        onTogglePause = onPomoTogglePause,
                                        onStartBreak = onPomoStartBreak,
                                        onSkip = onPomoSkip,
                                        onStop = onPomoStop,
                                        onCheckDue = onPomoCheckDue,
                                        onRefresh = onPomoRefresh,
                                        onReset = onPomoReset,
                                    )
                                    // Settled, interactive and RESUMED: only then does the day's dial take the bezel.
                                    else -> DayThreadScreen(state = s, isActivePage = pagerState.settledPage == 2 && pagerState.currentPage == 2)
                                }
                            }
                        }
                    }
                }
                composable(Routes.POMODORO) {
                    val s = stateRef.value ?: return@composable
                    PomodoroScreen(
                        state = s,
                        onStart = onPomoStart,
                        onTogglePause = onPomoTogglePause,
                        onStartBreak = onPomoStartBreak,
                        onSkip = onPomoSkip,
                        onStop = onPomoStop,
                        onCheckDue = onPomoCheckDue,
                        onRefresh = onPomoRefresh,
                        onReset = onPomoReset,
                    )
                }
                composable(
                    Routes.DETAIL,
                    arguments = listOf(navArgument("adjust") { type = NavType.BoolType; defaultValue = false }),
                ) { entry ->
                    val id = entry.arguments?.getString("id").orEmpty()
                    val adjust = entry.arguments?.getBoolean("adjust") == true
                    val s = stateRef.value ?: return@composable
                    val onStopDetail = remember(vm, nav) { { tid: String -> vm.stop(tid); nav.popBackStack(); Unit } }
                    val onGoneDetail = remember(nav) { { if (nav.currentDestination?.route == Routes.DETAIL) nav.popBackStack(); Unit } }
                    TimerDetailScreen(
                        state = s,
                        timerId = id,
                        onToggle = onToggle,
                        onAdjust = onAdjust,
                        onBookmark = onBookmark,
                        onStop = onStopDetail,
                        onGone = onGoneDetail,
                        startAdjusting = adjust,
                        onClassify = { tid, door ->
                            nav.navigate(
                                when (door) {
                                    ClassifyDoor.PROJECT -> Routes.dial(SelectorKind.PROJECTS, tid)
                                    ClassifyDoor.TAGS -> Routes.dial(SelectorKind.TAGS, tid)
                                    ClassifyDoor.TITLE -> Routes.text(DraftKind.TITLE, tid)
                                    ClassifyDoor.NOTE -> Routes.text(DraftKind.NOTE, tid)
                                },
                            ) { launchSingleTop = true }
                        },
                    )
                }
                composable(
                    Routes.DIAL,
                    arguments = listOf(navArgument("assign") { type = NavType.StringType; nullable = true; defaultValue = null }),
                ) { entry ->
                    val s = stateRef.value ?: return@composable
                    val kind = SelectorKind.parse(entry.arguments?.getString("kind"))
                    val assignId = entry.arguments?.getString("assign")
                    val assigning = assignId?.let(s::timer)
                    // The entry left the watch while its selector was open: nothing to classify any more.
                    LaunchedEffect(assignId != null && assigning == null) { if (assignId != null && assigning == null) nav.popBackStack() }
                    if (assignId != null && assigning == null) return@composable
                    val onStartPicked = { id: String, focus: Long? ->
                        when (kind) {
                            SelectorKind.FAVORITES -> vm.start(id, focus)
                            SelectorKind.PROJECTS -> vm.startProject(id, focus)
                            SelectorKind.TAGS -> vm.startTag(id, focus)
                        }
                        // Reached from the deck or from «+ Nuevo»: always land back on the deck.
                        onToDeck()
                    }
                    val onAssign = { id: String, add: Boolean ->
                        val tid = assigning!!.id
                        if (kind == SelectorKind.PROJECTS) vm.assignProject(tid, if (add) id else null) else vm.assignTag(tid, id, add)
                        nav.popBackStack()
                        Unit
                    }
                    if (LocalDensity.current.fontScale >= LARGE_TYPE_SCALE && kind != SelectorKind.FAVORITES) {
                        // Large type: the same choices as a centred scrolling list, nothing clipped.
                        if (kind == SelectorKind.PROJECTS) {
                            ProjectPickerScreen(
                                state = s,
                                currentId = assigning?.projectId,
                                onAssign = if (assigning != null) onAssign else null,
                                onStartProject = { onStartPicked(it, null) },
                            )
                        } else {
                            TagPickerScreen(
                                state = s,
                                currentIds = assigning?.tagIds.orEmpty(),
                                onAssign = if (assigning != null) onAssign else null,
                                onStartTag = { onStartPicked(it, null) },
                            )
                        }
                    } else {
                        RadialDialScreen(
                            state = s,
                            kind = kind,
                            onStart = onStartPicked,
                            onOpenActive = { tid -> nav.navigate(Routes.detail(tid)) },
                            assigning = assigning,
                            onAssign = onAssign,
                        )
                    }
                }
                composable(Routes.TEXT) { entry ->
                    val s = stateRef.value ?: return@composable
                    val kind = runCatching { DraftKind.valueOf(entry.arguments?.getString("kind").orEmpty()) }.getOrDefault(DraftKind.NOTE)
                    TextEntryScreen(
                        state = s,
                        timerId = entry.arguments?.getString("id").orEmpty(),
                        kind = kind,
                        onKeep = vm::keepDraft,
                        onDiscard = { vm.discardDraft(it) },
                        onSave = { draft, done -> vm.saveDraft(draft, done) },
                        onDone = { nav.popBackStack() },
                    )
                }
                composable(Routes.MORE) {
                    val s = stateRef.value ?: return@composable
                    MoreScreen(
                        state = s,
                        onOpenGoals = onOpenGoals,
                        onOpenDraft = { d -> nav.navigate(Routes.text(d.kind, d.timerId)) },
                        onOpenSettings = onOpenSettings,
                    )
                }
                composable(Routes.NEW_ENTRY) {
                    val s = stateRef.value ?: return@composable
                    NewEntryScreen(
                        state = s,
                        onStartFree = {
                            vm.startFree()
                            nav.popBackStack(Routes.DECK, inclusive = false)
                        },
                        onOpenProjects = { nav.navigate(Routes.PICK_PROJECT) { launchSingleTop = true } },
                        onOpenTags = { nav.navigate(Routes.PICK_TAG) { launchSingleTop = true } },
                        onOpenFavorites = { onOpenSelector(SelectorKind.FAVORITES) },
                    )
                }
                composable(Routes.PICK_PROJECT) {
                    val s = stateRef.value ?: return@composable
                    ProjectPickerScreen(
                        state = s,
                        onStartProject = { id ->
                            vm.startProject(id)
                            nav.popBackStack(Routes.DECK, inclusive = false)
                        },
                    )
                }
                composable(Routes.PICK_TAG) {
                    val s = stateRef.value ?: return@composable
                    TagPickerScreen(
                        state = s,
                        onStartTag = { id ->
                            vm.startTag(id)
                            nav.popBackStack(Routes.DECK, inclusive = false)
                        },
                    )
                }
                composable(Routes.GOALS) {
                    val s = stateRef.value ?: return@composable
                    GoalsDialScreen(
                        state = s,
                        onStart = { projectId, tagId -> vm.startFiltered(projectId, tagId); onToDeck() },
                        onOpenActive = { tid -> vm.select(tid); onToDeck() },
                        onLink = { goalId, other -> vm.linkGoals(goalId, other) },
                    )
                }
                composable(Routes.SETTINGS) {
                    val s = stateRef.value ?: return@composable
                    val syncing by vm.syncing.collectAsStateWithLifecycle()
                    PairingSettingsScreen(
                        state = s,
                        syncing = syncing,
                        onPair = vm::pair,
                        onSetServerUrl = { vm.setServerUrl(it) },
                        onSyncNow = { vm.syncNow() },
                        onPrivacy = { vm.setPrivacy(it) },
                        onUnpair = { vm.unpair() },
                    )
                }
            }
        }

        if (!ambient.isAmbient) {
            UndoBanner(vm)
            MessageBanner(vm)
        }

        if (ambient.isAmbient) AmbientScreen(state, ambient)
    }
    }
    }
}

/** Isolated overlay: undo banner state changes never recompose ChronoApp or the home pager. */
@Composable
private fun UndoBanner(vm: MainViewModel) {
    val undo by vm.undo.collectAsStateWithLifecycle()
    val info = undo ?: return
    Box(Modifier.fillMaxSize().padding(top = 30.dp), contentAlignment = Alignment.TopCenter) {
        CompactButton(
            onClick = { vm.undoStop() },
            label = {
                Text(
                    stringResource(R.string.stopped_banner, info.title) + " · " + stringResource(R.string.action_undo),
                    style = ChronoType.meta,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            },
            colors = ButtonDefaults.buttonColors(
                containerColor = MaterialTheme.colorScheme.surfaceContainerHigh,
                contentColor = MaterialTheme.colorScheme.onSurface,
            ),
        )
    }
}

/** Isolated overlay: transient toast messages never recompose ChronoApp or the home pager. */
@Composable
private fun MessageBanner(vm: MainViewModel) {
    val message by vm.message.collectAsStateWithLifecycle()
    LaunchedEffect(message) {
        if (message != null) {
            delay(2_500)
            vm.clearMessage()
        }
    }
    val msg = message ?: return
    Box(Modifier.fillMaxSize().padding(top = 28.dp, start = 24.dp, end = 24.dp), contentAlignment = Alignment.TopCenter) {
        // Opaque: it covers the title under it for a moment instead of being printed through it.
        Text(
            msg,
            style = ChronoType.meta,
            color = MaterialTheme.colorScheme.onSurface,
            textAlign = TextAlign.Center,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier
                .background(MaterialTheme.colorScheme.surfaceContainerHigh, ChronoShapes.pill)
                .padding(horizontal = 14.dp, vertical = 10.dp),
        )
    }
}
