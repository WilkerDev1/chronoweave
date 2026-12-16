package dev.chronoweave.wear.ui

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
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
import androidx.wear.compose.navigation.composable
import androidx.wear.compose.navigation.rememberSwipeDismissableNavController
import dev.chronoweave.wear.R
import dev.chronoweave.wear.graph
import dev.chronoweave.wear.ui.components.AmbientScreen
import dev.chronoweave.wear.ui.components.AmbientUi
import dev.chronoweave.wear.ui.components.LocalAmbient
import dev.chronoweave.wear.ui.components.rememberChronoHaptics
import dev.chronoweave.wear.ui.components.rememberNow
import dev.chronoweave.wear.ui.deck.DeckScreen
import dev.chronoweave.wear.ui.detail.TimerDetailScreen
import dev.chronoweave.wear.ui.dial.RadialDialScreen
import dev.chronoweave.wear.ui.goals.GoalsDialScreen
import dev.chronoweave.wear.ui.newentry.NewEntryScreen
import dev.chronoweave.wear.ui.newentry.ProjectPickerScreen
import dev.chronoweave.wear.ui.newentry.TagPickerScreen
import dev.chronoweave.wear.ui.settings.PairingSettingsScreen
import dev.chronoweave.wear.ui.pomodoro.PomodoroScreen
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
    const val DETAIL = "detail/{id}"
    const val DIAL = "dial"
    const val GOALS = "goals"
    const val SETTINGS = "settings"
    const val POMODORO = "pomodoro"
    const val NEW_ENTRY = "new_entry"
    const val PICK_PROJECT = "pick_project"
    const val PICK_TAG = "pick_tag"
    fun detail(id: String) = "detail/$id"
}

@Composable
private fun ChronoApp(vm: MainViewModel, deepLink: DeepLinks.Request?, onDeepLinkConsumed: () -> Unit) {
    val state by vm.state.collectAsStateWithLifecycle()
    val undo by vm.undo.collectAsStateWithLifecycle()
    val syncing by vm.syncing.collectAsStateWithLifecycle()
    val message by vm.message.collectAsStateWithLifecycle()
    val startGrace by vm.startGrace.collectAsStateWithLifecycle()
    val ambient = LocalAmbient.current
    val nav = rememberSwipeDismissableNavController()

    // One shared tick: only while something runs (a clock, or a Pomodoro break) and the app is interactive.
    val now = rememberNow(ticking = state?.hasRunning == true || state?.pomodoro?.phase?.isBreak == true)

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
    LaunchedEffect(message) {
        if (message != null) {
            delay(2_500)
            vm.clearMessage()
        }
    }

    // Destination lambdas are kept by the nav graph and do not see later values of captured locals, so the
    // per-second clock and the state are read through State objects inside each destination. Capturing `now`
    // directly froze every elapsed clock until some unrelated change rebuilt the graph.
    val nowState = rememberUpdatedState(now)
    val stateRef = rememberUpdatedState(state)
    val syncingState = rememberUpdatedState(syncing)
    val graceState = rememberUpdatedState(startGrace)

    ProvideChronoAccent(state?.accentDarkHex) {
    AppScaffold(timeText = { if (!ambient.isAmbient) TimeText() }) {
        if (state != null) {
            SwipeDismissableNavHost(navController = nav, startDestination = Routes.DECK) {
                composable(Routes.DECK) {
                    // Home pager: Page 0 = main Deck (still shows running Pomodoro in summary),
                    // swipe right→left = Page 1 dedicated Pomodoro view, swipe left→right = back to Deck
                    // without triggering SwipeDismissableNavHost exit.
                    val pagerState = rememberPagerState(initialPage = 0) { 2 }
                    val scope = rememberCoroutineScope()
                    val haptics = rememberChronoHaptics()
                    LaunchedEffect(pagerState) {
                        snapshotFlow { pagerState.settledPage }
                            .distinctUntilChanged()
                            .drop(1)
                            .collect { haptics.tick() }
                    }
                    HorizontalPagerScaffold(pagerState = pagerState) {
                        HorizontalPager(
                            state = pagerState,
                            flingBehavior = PagerScaffoldDefaults.snapWithSpringFlingBehavior(state = pagerState),
                            modifier = Modifier.fillMaxSize(),
                        ) { page ->
                            val s = stateRef.value ?: return@HorizontalPager
                            AnimatedPage(pageIndex = page, pagerState = pagerState) {
                                when (page) {
                                    0 -> DeckScreen(
                                        state = s,
                                        now = nowState.value,
                                        onOpenDetail = { id -> vm.select(id); nav.navigate(Routes.detail(id)) },
                                        onToggle = { vm.toggle(it) },
                                        onStart = { vm.start(it) },
                                        onStartFree = { vm.startFree() },
                                        onSelect = { vm.select(it) },
                                        onOpenNewEntry = { nav.navigate(Routes.NEW_ENTRY) { launchSingleTop = true } },
                                        onOpenGoals = { nav.navigate(Routes.GOALS) },
                                        onOpenSettings = { nav.navigate(Routes.SETTINGS) },
                                        onOpenPomodoro = { scope.launch { pagerState.animateScrollToPage(1) } },
                                        startGrace = graceState.value,
                                        isActivePage = pagerState.currentPage == 0,
                                        onAdjust = { tid, delta -> vm.adjust(tid, delta) },
                                        onGraceEnd = { vm.clearStartGrace(it) },
                                        onBookmark = { tid, done -> vm.bookmark(tid, done) },
                                    )
                                    else -> PomodoroScreen(
                                        state = s,
                                        now = nowState.value,
                                        isActivePage = pagerState.currentPage == 1,
                                        onStart = { activityId, preset -> vm.pomodoroStart(activityId, preset) },
                                        onTogglePause = { vm.pomodoroTogglePause() },
                                        onStartBreak = { vm.pomodoroStartBreak() },
                                        onSkip = { vm.pomodoroSkip() },
                                        onStop = { vm.pomodoroStop() },
                                        onCheckDue = { vm.pomodoroCheckDue() },
                                        onRefresh = { vm.pomodoroRefresh() },
                                    )
                                }
                            }
                        }
                    }
                }
                composable(Routes.POMODORO) {
                    val s = stateRef.value ?: return@composable
                    PomodoroScreen(
                        state = s,
                        now = nowState.value,
                        onStart = { activityId, preset -> vm.pomodoroStart(activityId, preset) },
                        onTogglePause = { vm.pomodoroTogglePause() },
                        onStartBreak = { vm.pomodoroStartBreak() },
                        onSkip = { vm.pomodoroSkip() },
                        onStop = { vm.pomodoroStop() },
                        onCheckDue = { vm.pomodoroCheckDue() },
                        onRefresh = { vm.pomodoroRefresh() },
                    )
                }
                composable(Routes.DETAIL) { entry ->
                    val id = entry.arguments?.getString("id").orEmpty()
                    val s = stateRef.value ?: return@composable
                    TimerDetailScreen(
                        state = s,
                        timerId = id,
                        now = nowState.value,
                        onToggle = { vm.toggle(it) },
                        onAdjust = { tid, delta -> vm.adjust(tid, delta) },
                        onBookmark = { tid, done -> vm.bookmark(tid, done) },
                        onStop = { tid -> vm.stop(tid); nav.popBackStack() },
                        onGone = { if (nav.currentDestination?.route == Routes.DETAIL) nav.popBackStack() },
                    )
                }
                composable(Routes.DIAL) {
                    val s = stateRef.value ?: return@composable
                    RadialDialScreen(
                        state = s,
                        onStart = { activityId, focus ->
                            vm.start(activityId, focus)
                            // Reached from the deck or from «+ Nuevo › Favoritos»: always land back on the deck.
                            nav.popBackStack(Routes.DECK, inclusive = false)
                        },
                        onOpenActive = { tid -> nav.navigate(Routes.detail(tid)) },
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
                        onOpenFavorites = { nav.navigate(Routes.DIAL) { launchSingleTop = true } },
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
                    GoalsDialScreen(state = s, now = nowState.value)
                }
                composable(Routes.SETTINGS) {
                    val s = stateRef.value ?: return@composable
                    PairingSettingsScreen(
                        state = s,
                        syncing = syncingState.value,
                        onPair = vm::pair,
                        onSetServerUrl = { vm.setServerUrl(it) },
                        onSyncNow = { vm.syncNow() },
                        onPrivacy = { vm.setPrivacy(it) },
                        onUnpair = { vm.unpair() },
                    )
                }
            }
        }

        // Undo banner after a Stop (the STOP is held locally for the same window).
        undo?.let { info ->
            if (!ambient.isAmbient) {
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
        }
        message?.let { msg ->
            if (!ambient.isAmbient) {
                Box(Modifier.fillMaxSize().padding(top = 30.dp), contentAlignment = Alignment.TopCenter) {
                    Text(msg, style = ChronoType.meta, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
        }

        if (ambient.isAmbient) AmbientScreen(state, ambient)
    }
    }
}
