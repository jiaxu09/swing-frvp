package com.frvp.app.ui

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.frvp.app.data.FrvpRepository
import com.frvp.app.domain.FrvpCalculator
import com.frvp.app.domain.Trendlines
import com.frvp.app.model.CalendarEvent
import com.frvp.app.model.FrvpSnapshot
import com.frvp.app.model.Kline
import com.frvp.app.model.SymbolInfo
import com.frvp.app.model.Timeframe
import com.frvp.app.model.TimeframeTrendlines
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

data class LayerVisibility(
    val upper4h: Boolean = true,
    val lower4h: Boolean = true,
    val frvp4h: Boolean = true,
    val upper1d: Boolean = true,
    val lower1d: Boolean = true,
    val frvp1d: Boolean = true,
    val upper1w: Boolean = true,
    val lower1w: Boolean = true,
    val frvp1w: Boolean = true,
    val showPivots: Boolean = true,
    val showFrvpHL: Boolean = false,
) {
    fun isUpperVisible(tf: Timeframe): Boolean = when (tf) {
        Timeframe.TF_4H -> upper4h
        Timeframe.TF_1D -> upper1d
        Timeframe.TF_1W -> upper1w
    }

    fun isLowerVisible(tf: Timeframe): Boolean = when (tf) {
        Timeframe.TF_4H -> lower4h
        Timeframe.TF_1D -> lower1d
        Timeframe.TF_1W -> lower1w
    }

    fun isFrvpVisible(tf: Timeframe): Boolean = when (tf) {
        Timeframe.TF_4H -> frvp4h
        Timeframe.TF_1D -> frvp1d
        Timeframe.TF_1W -> frvp1w
    }
}

data class ReplayState(
    val active: Boolean = false,
    val playing: Boolean = false,
    val pickMode: Boolean = false,
    val index: Int = 0,
    val maxIndex: Int = 0,
    val minIndex: Int = 0,
    val speedMs: Long = 350L,
)

data class FrvpUiState(
    val loading: Boolean = true,
    val error: String? = null,
    val symbols: List<SymbolInfo> = emptyList(),
    val selectedSymbolId: String = "BTC",
    val displayTf: Timeframe = Timeframe.TF_4H,
    val layers: LayerVisibility = LayerVisibility(),
    val replay: ReplayState = ReplayState(),
    val displayKlines: List<Kline> = emptyList(),
    val displayGrid: List<Long> = emptyList(),
    val trendlines: Map<Timeframe, TimeframeTrendlines?> = emptyMap(),
    val frvp: Map<Timeframe, FrvpSnapshot?> = emptyMap(),
    val calendarEvents: List<CalendarEvent> = emptyList(),
)

class MainViewModel(application: Application) : AndroidViewModel(application) {
    companion object {
        private const val EXTEND_RIGHT_BARS = 15
    }

    private val repo = FrvpRepository(application)
    private val _uiState = MutableStateFlow(FrvpUiState())
    val uiState: StateFlow<FrvpUiState> = _uiState.asStateFlow()

    private var allKlines: Map<Timeframe, List<Kline>> = emptyMap()
    private var allFrvpHistory: Map<Timeframe, List<FrvpSnapshot>> = emptyMap()
    private var replayJob: Job? = null

    init {
        viewModelScope.launch {
            // 1. Show cached data immediately if available, then auto-refresh from GitHub Pages.
            loadInitialInternal(forceRefresh = false, showLoadingIfEmpty = true)
            loadInitialInternal(forceRefresh = true, showLoadingIfEmpty = false)
        }
    }

    fun loadInitial(forceRefresh: Boolean) {
        viewModelScope.launch {
            loadInitialInternal(forceRefresh = forceRefresh, showLoadingIfEmpty = true)
        }
    }

    private suspend fun loadInitialInternal(forceRefresh: Boolean, showLoadingIfEmpty: Boolean) {
        if (showLoadingIfEmpty || _uiState.value.displayKlines.isEmpty()) {
            _uiState.update { it.copy(loading = true, error = null) }
        }
        try {
            val symbols = repo.loadSymbols(forceRefresh)
            val targetId = _uiState.value.selectedSymbolId.takeIf { id ->
                symbols.any { it.id == id }
            } ?: symbols.firstOrNull()?.id ?: "BTC"

            val calendar = repo.loadCalendarEvents(forceRefresh)
            allKlines = repo.loadKlines(targetId, forceRefresh)
            allFrvpHistory = repo.loadFrvpHistory(targetId, allKlines, forceRefresh)

            _uiState.update {
                it.copy(
                    symbols = symbols,
                    selectedSymbolId = targetId,
                    calendarEvents = calendar,
                    loading = false,
                )
            }
            recompute()
        } catch (e: Exception) {
            if (_uiState.value.displayKlines.isEmpty()) {
                _uiState.update { it.copy(loading = false, error = e.message ?: "加载失败") }
            } else {
                _uiState.update { it.copy(loading = false) }
            }
        }
    }

    fun selectSymbol(symbolId: String) {
        if (symbolId == _uiState.value.selectedSymbolId) return
        stopReplay()
        viewModelScope.launch {
            _uiState.update {
                it.copy(
                    selectedSymbolId = symbolId,
                    loading = true,
                    error = null,
                    replay = ReplayState(),
                )
            }
            try {
                allKlines = repo.loadKlines(symbolId, forceRefresh = false)
                allFrvpHistory = repo.loadFrvpHistory(symbolId, allKlines, forceRefresh = false)
                _uiState.update { it.copy(loading = false) }
                recompute()
            } catch (e: Exception) {
                _uiState.update { it.copy(loading = false, error = e.message ?: "切换标的失败") }
            }
        }
    }

    fun selectTimeframe(tf: Timeframe) {
        if (tf == _uiState.value.displayTf) return
        val full = allKlines[tf].orEmpty()
        val maxIdx = (full.size - 1).coerceAtLeast(0)
        val minIdx = (tf.defaultSwingLen + 5).coerceAtMost(maxIdx)
        val newReplay = if (_uiState.value.replay.active) {
            _uiState.value.replay.copy(
                playing = false,
                minIndex = minIdx,
                maxIndex = maxIdx,
                index = maxIdx,
            )
        } else {
            ReplayState(minIndex = minIdx, maxIndex = maxIdx, index = maxIdx)
        }
        if (!newReplay.playing) replayJob?.cancel()
        _uiState.update { it.copy(displayTf = tf, replay = newReplay) }
        recompute()
    }

    fun updateLayers(transform: (LayerVisibility) -> LayerVisibility) {
        _uiState.update { it.copy(layers = transform(it.layers)) }
    }

    fun toggleReplay() {
        val cur = _uiState.value.replay
        if (cur.active) {
            stopReplay()
            _uiState.update { it.copy(replay = ReplayState()) }
            recompute()
        } else {
            val tf = _uiState.value.displayTf
            val full = allKlines[tf].orEmpty()
            val maxIdx = (full.size - 1).coerceAtLeast(0)
            val minIdx = (tf.defaultSwingLen + 5).coerceAtMost(maxIdx)
            val startIdx = (maxIdx - 40).coerceAtLeast(minIdx)
            _uiState.update {
                it.copy(
                    replay = ReplayState(
                        active = true,
                        playing = false,
                        pickMode = false,
                        index = startIdx,
                        minIndex = minIdx,
                        maxIndex = maxIdx,
                        speedMs = cur.speedMs,
                    )
                )
            }
            recompute()
        }
    }

    fun setReplayIndex(idx: Int) {
        val cur = _uiState.value.replay
        val clamped = idx.coerceIn(cur.minIndex, cur.maxIndex)
        _uiState.update { it.copy(replay = cur.copy(index = clamped, pickMode = false)) }
        recompute()
    }

    fun stepReplay(delta: Int) {
        setReplayIndex(_uiState.value.replay.index + delta)
    }

    fun jumpReplayToStart() {
        setReplayIndex(_uiState.value.replay.minIndex)
    }

    fun toggleReplayPickMode() {
        val cur = _uiState.value.replay
        if (!cur.active) return
        if (!cur.pickMode) stopReplay()
        _uiState.update { it.copy(replay = cur.copy(pickMode = !cur.pickMode, playing = false)) }
    }

    fun setReplaySpeed(speedMs: Long) {
        val wasPlaying = _uiState.value.replay.playing
        _uiState.update { it.copy(replay = it.replay.copy(speedMs = speedMs)) }
        if (wasPlaying) startReplayLoop()
    }

    fun togglePlayReplay() {
        val cur = _uiState.value.replay
        if (!cur.active) return
        if (cur.playing) {
            stopReplay()
        } else {
            if (cur.index >= cur.maxIndex) {
                setReplayIndex(cur.minIndex)
            }
            startReplayLoop()
        }
    }

    private fun startReplayLoop() {
        replayJob?.cancel()
        _uiState.update { it.copy(replay = it.replay.copy(playing = true, pickMode = false)) }
        replayJob = viewModelScope.launch {
            while (isActive) {
                delay(_uiState.value.replay.speedMs)
                val cur = _uiState.value.replay
                if (!cur.active || !cur.playing) break
                if (cur.index >= cur.maxIndex) {
                    _uiState.update { it.copy(replay = cur.copy(playing = false)) }
                    break
                }
                _uiState.update { it.copy(replay = cur.copy(index = cur.index + 1)) }
                recompute()
            }
        }
    }

    private fun stopReplay() {
        replayJob?.cancel()
        replayJob = null
        _uiState.update { it.copy(replay = it.replay.copy(playing = false, pickMode = false)) }
    }

    private fun recompute() {
        val state = _uiState.value
        val tf = state.displayTf
        val fullDisplay = allKlines[tf].orEmpty()
        if (fullDisplay.isEmpty()) {
            _uiState.update {
                it.copy(
                    displayKlines = emptyList(),
                    displayGrid = emptyList(),
                    trendlines = emptyMap(),
                    frvp = emptyMap(),
                )
            }
            return
        }

        val activeDisplay = if (state.replay.active) {
            val end = (state.replay.index + 1).coerceIn(1, fullDisplay.size)
            fullDisplay.subList(0, end)
        } else {
            fullDisplay
        }

        val curBar = activeDisplay.last()
        val curCloseMs = curBar.closeTime ?: curBar.time
        val lastHistIdx = activeDisplay.lastIndex
        val displayGrid = Trendlines.buildDisplayGrid(activeDisplay, tf.stepMs, EXTEND_RIGHT_BARS)

        val trendlinesMap = Timeframe.entries.associateWith { itemTf ->
            val tfKlines = if (!state.replay.active) {
                allKlines[itemTf].orEmpty()
            } else if (itemTf == tf) {
                activeDisplay
            } else {
                Trendlines.sliceClosedBefore(allKlines[itemTf].orEmpty(), curCloseMs)
            }
            if (tfKlines.isEmpty()) {
                null
            } else {
                Trendlines.computeTrendlines(
                    klines = tfKlines,
                    size = itemTf.defaultSwingLen,
                    tfStepMs = itemTf.stepMs,
                    tfHorizonBars = EXTEND_RIGHT_BARS,
                    displayGrid = displayGrid,
                    lastHistIdx = lastHistIdx,
                )
            }
        }

        val frvpMap = if (state.selectedSymbolId == FrvpRepository.FRVP_SYMBOL) {
            Timeframe.entries.associateWith { itemTf ->
                val hist = allFrvpHistory[itemTf].orEmpty()
                if (hist.isNotEmpty()) {
                    if (!state.replay.active) {
                        hist.last()
                    } else if (itemTf == tf) {
                        FrvpCalculator.findFrvpAtTime(hist, curBar.time, useCloseTime = false)
                    } else {
                        FrvpCalculator.findFrvpAtTime(hist, curCloseMs, useCloseTime = true)
                    }
                } else {
                    val tfKlines = if (!state.replay.active) {
                        allKlines[itemTf].orEmpty()
                    } else if (itemTf == tf) {
                        activeDisplay
                    } else {
                        Trendlines.sliceClosedBefore(allKlines[itemTf].orEmpty(), curCloseMs)
                    }
                    FrvpCalculator.computeSwingFrvp(tfKlines)
                }
            }
        } else {
            emptyMap()
        }

        _uiState.update {
            it.copy(
                displayKlines = activeDisplay,
                displayGrid = displayGrid,
                trendlines = trendlinesMap,
                frvp = frvpMap,
            )
        }
    }
}
