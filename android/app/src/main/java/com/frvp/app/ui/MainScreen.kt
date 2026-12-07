package com.frvp.app.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Layers
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Slider
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.frvp.app.data.FrvpRepository
import com.frvp.app.model.CalendarEvent
import com.frvp.app.model.FrvpSnapshot
import com.frvp.app.model.Timeframe
import com.frvp.app.ui.theme.FrvpColors
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

private val NZ_ZONE = ZoneId.of("Pacific/Auckland")
private val NZ_SHORT_FMT = DateTimeFormatter.ofPattern("MM-dd HH:mm", Locale.US).withZone(NZ_ZONE)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun MainScreen(viewModel: MainViewModel) {
    val state by viewModel.uiState.collectAsState()
    var showLayersSheet by remember { mutableStateOf(false) }
    var showEventsSheet by remember { mutableStateOf(false) }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(FrvpColors.Background)
            .statusBarsPadding()
            .navigationBarsPadding()
    ) {
        TopControlsBar(
            state = state,
            onSelectSymbol = viewModel::selectSymbol,
            onSelectTf = viewModel::selectTimeframe,
            onToggleReplay = viewModel::toggleReplay,
            onOpenLayers = { showLayersSheet = true },
            onRefresh = { viewModel.loadInitial(forceRefresh = true) },
        )

        if (state.replay.active) {
            ReplayControlsBar(
                replay = state.replay,
                currentTimeMs = state.displayKlines.lastOrNull()?.time,
                onJumpStart = viewModel::jumpReplayToStart,
                onStepPrev = { viewModel.stepReplay(-1) },
                onTogglePlay = viewModel::togglePlayReplay,
                onStepNext = { viewModel.stepReplay(1) },
                onTogglePick = viewModel::toggleReplayPickMode,
                onChangeSpeed = viewModel::setReplaySpeed,
                onSeek = viewModel::setReplayIndex,
                onExit = viewModel::toggleReplay,
            )
        }

        Box(
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth()
        ) {
            when {
                state.loading && state.displayKlines.isEmpty() -> {
                    CircularProgressIndicator(
                        modifier = Modifier.align(Alignment.Center),
                        color = FrvpColors.Accent,
                    )
                }
                state.error != null && state.displayKlines.isEmpty() -> {
                    Column(
                        modifier = Modifier
                            .align(Alignment.Center)
                            .padding(16.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        Text(state.error ?: "加载失败", color = FrvpColors.CandleDown)
                        Spacer(Modifier.height(8.dp))
                        Button(onClick = { viewModel.loadInitial(forceRefresh = true) }) {
                            Text("重试")
                        }
                    }
                }
                else -> {
                    CandlestickChart(
                        klines = state.displayKlines,
                        displayGrid = state.displayGrid,
                        trendlines = state.trendlines,
                        frvp = state.frvp,
                        displayTf = state.displayTf,
                        layers = state.layers,
                        replayPickMode = state.replay.pickMode,
                        onPickReplayIndex = viewModel::setReplayIndex,
                        modifier = Modifier.fillMaxSize(),
                    )
                }
            }
        }

        if (state.selectedSymbolId == FrvpRepository.FRVP_SYMBOL && state.frvp.isNotEmpty()) {
            FrvpSummaryStrip(frvp = state.frvp, layers = state.layers)
        }

        // Mirror the web frontend's logic (see web/chart.js renderCalendarStrip):
        // 1. Only US events with importance >= threshold and still in the future.
        // 2. Prefer events within the next 7 days ("美国重要事件(未来7天)").
        // 3. If none within 7 days but a later one exists, fall back to showing
        //    just that single next event ("下个美国重要事件").
        // 4. If there are no future relevant events at all, hide the strip entirely.
        val now = System.currentTimeMillis()
        val windowEnd = now + 7L * 24 * 3600 * 1000
        val relevantEvents = state.calendarEvents.filter { it.time > now }
        val within7Days = relevantEvents.filter { it.time <= windowEnd }
        val (stripTitle, stripEvents) = when {
            within7Days.isNotEmpty() -> "美国重要事件(未来7天)" to within7Days
            relevantEvents.isNotEmpty() -> "下个美国重要事件" to listOf(relevantEvents.first())
            else -> "美国重要事件(未来7天)" to emptyList()
        }
        if (stripEvents.isNotEmpty()) {
            CalendarStrip(
                title = stripTitle,
                events = stripEvents,
                onClick = { showEventsSheet = true },
            )
        }
    }

    if (showLayersSheet) {
        ModalBottomSheet(
            onDismissRequest = { showLayersSheet = false },
            containerColor = FrvpColors.Surface,
        ) {
            LayersSheetContent(
                layers = state.layers,
                isBtc = state.selectedSymbolId == FrvpRepository.FRVP_SYMBOL,
                onUpdate = viewModel::updateLayers,
            )
        }
    }

    if (showEventsSheet) {
        ModalBottomSheet(
            onDismissRequest = { showEventsSheet = false },
            containerColor = FrvpColors.Surface,
        ) {
            EventsSheetContent(events = state.calendarEvents.filter { it.time > System.currentTimeMillis() })
        }
    }
}

@Composable
private fun TopControlsBar(
    state: FrvpUiState,
    onSelectSymbol: (String) -> Unit,
    onSelectTf: (Timeframe) -> Unit,
    onToggleReplay: () -> Unit,
    onOpenLayers: () -> Unit,
    onRefresh: () -> Unit,
) {
    var symbolMenuOpen by remember { mutableStateOf(false) }
    val activeLabel = state.symbols.firstOrNull { it.id == state.selectedSymbolId }?.id ?: state.selectedSymbolId

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(FrvpColors.Surface)
            .padding(horizontal = 8.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Box {
            Text(
                text = "$activeLabel ▾",
                color = FrvpColors.TextPrimary,
                fontWeight = FontWeight.SemiBold,
                fontSize = 14.sp,
                modifier = Modifier
                    .border(1.dp, FrvpColors.Border, RoundedCornerShape(6.dp))
                    .clickable { symbolMenuOpen = true }
                    .padding(horizontal = 10.dp, vertical = 6.dp),
            )
            DropdownMenu(
                expanded = symbolMenuOpen,
                onDismissRequest = { symbolMenuOpen = false },
            ) {
                state.symbols.forEach { sym ->
                    DropdownMenuItem(
                        text = { Text(sym.label, fontSize = 13.sp) },
                        onClick = {
                            symbolMenuOpen = false
                            onSelectSymbol(sym.id)
                        },
                    )
                }
            }
        }

        Timeframe.entries.forEach { tf ->
            FilterChip(
                selected = state.displayTf == tf,
                onClick = { onSelectTf(tf) },
                label = { Text(tf.displayLabel, fontSize = 12.sp) },
            )
        }

        Spacer(Modifier.weight(1f))

        TextButton(onClick = onToggleReplay) {
            Text(
                text = if (state.replay.active) "退出" else "回放",
                color = if (state.replay.active) FrvpColors.CandleDown else FrvpColors.Accent,
                fontSize = 12.sp,
            )
        }

        IconButton(onClick = onOpenLayers, modifier = Modifier.size(34.dp)) {
            Icon(Icons.Default.Layers, contentDescription = "图层", tint = FrvpColors.TextPrimary)
        }

        IconButton(onClick = onRefresh, modifier = Modifier.size(34.dp)) {
            Icon(Icons.Default.Refresh, contentDescription = "刷新", tint = FrvpColors.TextPrimary)
        }
    }
}

@Composable
private fun ReplayControlsBar(
    replay: ReplayState,
    currentTimeMs: Long?,
    onJumpStart: () -> Unit,
    onStepPrev: () -> Unit,
    onTogglePlay: () -> Unit,
    onStepNext: () -> Unit,
    onTogglePick: () -> Unit,
    onChangeSpeed: (Long) -> Unit,
    onSeek: (Int) -> Unit,
    onExit: () -> Unit,
) {
    val speeds = listOf(700L to "1x", 350L to "2x", 140L to "5x", 70L to "10x")
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(FrvpColors.SurfaceVariant)
            .padding(horizontal = 10.dp, vertical = 6.dp)
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            TextButton(onClick = onJumpStart) { Text("⏮", fontSize = 13.sp) }
            TextButton(onClick = onStepPrev) { Text("◀", fontSize = 13.sp) }
            IconButton(onClick = onTogglePlay, modifier = Modifier.size(32.dp)) {
                Icon(
                    imageVector = if (replay.playing) Icons.Default.Pause else Icons.Default.PlayArrow,
                    contentDescription = "播放/暂停",
                    tint = FrvpColors.Accent,
                )
            }
            TextButton(onClick = onStepNext) { Text("▶|", fontSize = 13.sp) }
            Text(
                text = if (replay.pickMode) "点K线" else "选起点",
                color = if (replay.pickMode) FrvpColors.Frvp4h else FrvpColors.TextPrimary,
                fontSize = 12.sp,
                modifier = Modifier
                    .border(
                        1.dp,
                        if (replay.pickMode) FrvpColors.Frvp4h else FrvpColors.Border,
                        RoundedCornerShape(4.dp),
                    )
                    .clickable { onTogglePick() }
                    .padding(horizontal = 6.dp, vertical = 4.dp),
            )
            Spacer(Modifier.weight(1f))
            val curSpeedLabel = speeds.firstOrNull { it.first == replay.speedMs }?.second ?: "2x"
            Text(
                text = curSpeedLabel,
                color = FrvpColors.Accent,
                fontSize = 12.sp,
                modifier = Modifier
                    .clickable {
                        val idx = speeds.indexOfFirst { it.first == replay.speedMs }
                        val next = speeds[(idx + 1) % speeds.size].first
                        onChangeSpeed(next)
                    }
                    .padding(horizontal = 6.dp, vertical = 4.dp),
            )
            TextButton(onClick = onExit) {
                Text("退出", color = FrvpColors.CandleDown, fontSize = 12.sp)
            }
        }
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier.fillMaxWidth(),
        ) {
            Slider(
                value = replay.index.toFloat(),
                onValueChange = { onSeek(it.toInt()) },
                valueRange = replay.minIndex.toFloat()..replay.maxIndex.coerceAtLeast(replay.minIndex + 1).toFloat(),
                modifier = Modifier.weight(1f),
            )
            Spacer(Modifier.width(8.dp))
            Text(
                text = currentTimeMs?.let { NZ_SHORT_FMT.format(Instant.ofEpochMilli(it)) } ?: "",
                color = FrvpColors.TextSecondary,
                fontSize = 11.sp,
            )
        }
    }
}

@Composable
private fun FrvpSummaryStrip(
    frvp: Map<Timeframe, FrvpSnapshot?>,
    layers: LayerVisibility,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(FrvpColors.Surface)
            .horizontalScroll(rememberScrollState())
            .padding(horizontal = 8.dp, vertical = 6.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Timeframe.entries.forEach { tf ->
            val snap = frvp[tf] ?: return@forEach
            val color = when (tf) {
                Timeframe.TF_4H -> FrvpColors.Frvp4h
                Timeframe.TF_1D -> FrvpColors.Frvp1d
                Timeframe.TF_1W -> FrvpColors.Frvp1w
            }
            val enabled = layers.isFrvpVisible(tf)
            Column(
                modifier = Modifier
                    .border(1.dp, if (enabled) color.copy(alpha = 0.6f) else FrvpColors.Border, RoundedCornerShape(6.dp))
                    .background(FrvpColors.Background, RoundedCornerShape(6.dp))
                    .padding(horizontal = 8.dp, vertical = 5.dp)
            ) {
                Text(
                    text = "${tf.displayLabel} FRVP (${snap.barCount}根)",
                    color = color,
                    fontSize = 11.sp,
                    fontWeight = FontWeight.Bold,
                )
                Text(
                    text = "VAH:${"%.0f".format(snap.vah)}  POC:${"%.0f".format(snap.poc)}  VAL:${"%.0f".format(snap.valueAreaLow)}",
                    color = FrvpColors.TextPrimary,
                    fontSize = 11.sp,
                )
            }
        }
    }
}

@Composable
private fun CalendarStrip(
    title: String,
    events: List<CalendarEvent>,
    onClick: () -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(FrvpColors.SurfaceVariant)
            .clickable { onClick() }
            .horizontalScroll(rememberScrollState())
            .padding(horizontal = 10.dp, vertical = 9.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Text(
            text = "$title (${events.size}) ▴",
            color = FrvpColors.Accent,
            fontSize = 13.sp,
            fontWeight = FontWeight.SemiBold,
        )
        events.take(12).forEach { ev ->
            val timeStr = NZ_SHORT_FMT.format(Instant.ofEpochMilli(ev.time))
            Text(
                text = "[$timeStr] ${ev.title}",
                color = FrvpColors.TextPrimary,
                fontSize = 13.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier
                    .background(FrvpColors.Surface, RoundedCornerShape(6.dp))
                    .border(1.dp, FrvpColors.Border, RoundedCornerShape(6.dp))
                    .padding(horizontal = 8.dp, vertical = 4.dp),
            )
        }
    }
}

@Composable
private fun EventsSheetContent(events: List<CalendarEvent>) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 10.dp)
    ) {
        Text(
            text = "美国重要宏观事件 (${events.size})",
            color = FrvpColors.TextPrimary,
            fontSize = 16.sp,
            fontWeight = FontWeight.Bold,
        )
        Spacer(Modifier.height(10.dp))
        LazyColumn(
            modifier = Modifier
                .fillMaxWidth()
                .height(380.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            items(events) { ev ->
                val timeStr = NZ_SHORT_FMT.format(Instant.ofEpochMilli(ev.time))
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(FrvpColors.Background, RoundedCornerShape(8.dp))
                        .border(1.dp, FrvpColors.Border, RoundedCornerShape(8.dp))
                        .padding(10.dp)
                ) {
                    Text(
                        text = "$timeStr NZT",
                        color = FrvpColors.Accent,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.SemiBold,
                    )
                    Spacer(Modifier.height(2.dp))
                    Text(
                        text = ev.title,
                        color = FrvpColors.TextPrimary,
                        fontSize = 14.sp,
                    )
                    val meta = buildList {
                        if (ev.forecast.isNotBlank()) add("预期: ${ev.forecast}${ev.unit}")
                        if (ev.previous.isNotBlank()) add("前值: ${ev.previous}${ev.unit}")
                        if (ev.actual.isNotBlank()) add("公布: ${ev.actual}${ev.unit}")
                    }
                    if (meta.isNotEmpty()) {
                        Spacer(Modifier.height(4.dp))
                        Text(
                            text = meta.joinToString("  ·  "),
                            color = FrvpColors.TextSecondary,
                            fontSize = 12.sp,
                        )
                    }
                }
            }
        }
        Spacer(Modifier.height(16.dp))
    }
}

@Composable
private fun LayersSheetContent(
    layers: LayerVisibility,
    isBtc: Boolean,
    onUpdate: ((LayerVisibility) -> LayerVisibility) -> Unit,
) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 12.dp)
    ) {
        Text("图层显示设置", color = FrvpColors.TextPrimary, fontSize = 16.sp, fontWeight = FontWeight.Bold)
        Spacer(Modifier.height(10.dp))
        LayerToggleRow("4h 上轨(降)", layers.upper4h) { v -> onUpdate { it.copy(upper4h = v) } }
        LayerToggleRow("4h 下轨(升)", layers.lower4h) { v -> onUpdate { it.copy(lower4h = v) } }
        if (isBtc) LayerToggleRow("4h FRVP", layers.frvp4h) { v -> onUpdate { it.copy(frvp4h = v) } }

        LayerToggleRow("1d 上轨(降)", layers.upper1d) { v -> onUpdate { it.copy(upper1d = v) } }
        LayerToggleRow("1d 下轨(升)", layers.lower1d) { v -> onUpdate { it.copy(lower1d = v) } }
        if (isBtc) LayerToggleRow("1d FRVP", layers.frvp1d) { v -> onUpdate { it.copy(frvp1d = v) } }

        LayerToggleRow("1W 上轨(降)", layers.upper1w) { v -> onUpdate { it.copy(upper1w = v) } }
        LayerToggleRow("1W 下轨(升)", layers.lower1w) { v -> onUpdate { it.copy(lower1w = v) } }
        if (isBtc) LayerToggleRow("1W FRVP", layers.frvp1w) { v -> onUpdate { it.copy(frvp1w = v) } }

        LayerToggleRow("摆动点标记 (H/L)", layers.showPivots) { v -> onUpdate { it.copy(showPivots = v) } }
        if (isBtc) LayerToggleRow("FRVP H/L", layers.showFrvpHL) { v -> onUpdate { it.copy(showFrvpHL = v) } }
        Spacer(Modifier.height(16.dp))
    }
}

@Composable
private fun LayerToggleRow(label: String, checked: Boolean, onCheckedChange: (Boolean) -> Unit) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable { onCheckedChange(!checked) }
            .padding(vertical = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Checkbox(checked = checked, onCheckedChange = onCheckedChange)
        Text(label, color = FrvpColors.TextPrimary, fontSize = 14.sp)
    }
}
