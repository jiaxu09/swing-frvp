package com.frvp.app.ui

import android.graphics.Paint
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.detectTransformGestures
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.graphics.nativeCanvas
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.frvp.app.model.FrvpSnapshot
import com.frvp.app.model.Kline
import com.frvp.app.model.PivotType
import com.frvp.app.model.Timeframe
import com.frvp.app.model.TimeframeTrendlines
import com.frvp.app.ui.theme.FrvpColors
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

private val NZ_ZONE = ZoneId.of("Pacific/Auckland")
private val NZ_DATE_FMT = DateTimeFormatter.ofPattern("MM-dd HH:mm", Locale.US).withZone(NZ_ZONE)
private val NZ_FULL_FMT = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm", Locale.US).withZone(NZ_ZONE)

@Composable
fun CandlestickChart(
    klines: List<Kline>,
    displayGrid: List<Long>,
    trendlines: Map<Timeframe, TimeframeTrendlines?>,
    frvp: Map<Timeframe, FrvpSnapshot?>,
    displayTf: Timeframe,
    layers: LayerVisibility,
    replayPickMode: Boolean,
    onPickReplayIndex: (Int) -> Unit,
    modifier: Modifier = Modifier,
) {
    var visibleCount by remember { mutableFloatStateOf(90f) }
    var scrollOffsetBars by remember { mutableFloatStateOf(0f) } // bars from right edge
    var crosshairIdx by remember { mutableStateOf<Int?>(null) }

    LaunchedEffect(klines.size, displayTf) {
        val totalSlots = displayGrid.size.coerceAtLeast(klines.size)
        val maxOffset = (totalSlots - 15).coerceAtLeast(0).toFloat()
        scrollOffsetBars = scrollOffsetBars.coerceIn(0f, maxOffset)
        crosshairIdx = crosshairIdx?.takeIf { it < klines.size }
    }

    val axisTextPaint = remember {
        Paint().apply {
            color = android.graphics.Color.parseColor("#8B949E")
            textSize = 28f
            isAntiAlias = true
            typeface = android.graphics.Typeface.MONOSPACE
        }
    }
    val markerTextPaint = remember {
        Paint().apply {
            textSize = 26f
            isAntiAlias = true
            isFakeBoldText = true
            textAlign = Paint.Align.CENTER
        }
    }
    val tagTextPaint = remember {
        Paint().apply {
            color = android.graphics.Color.parseColor("#0D1117")
            textSize = 24f
            isAntiAlias = true
            isFakeBoldText = true
        }
    }

    Box(
        modifier = modifier
            .background(FrvpColors.Background)
            .pointerInput(klines.size, displayGrid.size) {
                detectTransformGestures { _, pan, zoom, _ ->
                    if (klines.isEmpty()) return@detectTransformGestures
                    val chartW = (size.width - 150f).coerceAtLeast(100f)
                    val newVisible = (visibleCount / zoom).coerceIn(20f, 350f)
                    visibleCount = newVisible
                    val barW = chartW / visibleCount
                    val deltaBars = pan.x / barW
                    val totalSlots = displayGrid.size.coerceAtLeast(klines.size)
                    val maxOffset = (totalSlots - 10).coerceAtLeast(0).toFloat()
                    scrollOffsetBars = (scrollOffsetBars + deltaBars).coerceIn(0f, maxOffset)
                }
            }
            .pointerInput(klines.size, displayGrid.size, replayPickMode) {
                detectTapGestures { offset ->
                    if (klines.isEmpty()) return@detectTapGestures
                    val chartW = (size.width - 150f).coerceAtLeast(100f)
                    val totalSlots = displayGrid.size.coerceAtLeast(klines.size)
                    val endSlot = (totalSlots - scrollOffsetBars).coerceIn(1f, totalSlots.toFloat())
                    val startSlot = endSlot - visibleCount
                    val barW = chartW / visibleCount
                    val tappedSlot = (startSlot + offset.x / barW).roundToInt()
                    val clampedIdx = tappedSlot.coerceIn(0, klines.lastIndex)
                    if (replayPickMode) {
                        onPickReplayIndex(clampedIdx)
                    } else {
                        crosshairIdx = if (crosshairIdx == clampedIdx) null else clampedIdx
                    }
                }
            }
    ) {
        Canvas(modifier = Modifier.fillMaxSize()) {
            if (klines.isEmpty()) return@Canvas

            val rightAxisW = 150f
            val bottomAxisH = 52f
            val chartW = (size.width - rightAxisW).coerceAtLeast(50f)
            val chartH = (size.height - bottomAxisH).coerceAtLeast(50f)

            val totalSlots = displayGrid.size.coerceAtLeast(klines.size)
            val endSlot = (totalSlots - scrollOffsetBars).coerceIn(1f, totalSlots.toFloat())
            val startSlot = endSlot - visibleCount
            val barW = chartW / visibleCount

            val firstVisBar = max(0, startSlot.toInt())
            val lastVisBar = min(klines.lastIndex, endSlot.toInt())
            if (firstVisBar > lastVisBar) return@Canvas

            var minPrice = Double.POSITIVE_INFINITY
            var maxPrice = Double.NEGATIVE_INFINITY
            for (i in firstVisBar..lastVisBar) {
                val k = klines[i]
                if (k.low < minPrice) minPrice = k.low
                if (k.high > maxPrice) maxPrice = k.high
            }
            val pad = ((maxPrice - minPrice) * 0.08).coerceAtLeast(1e-6)
            minPrice -= pad
            maxPrice += pad
            val priceSpan = (maxPrice - minPrice).coerceAtLeast(1e-6)

            fun priceToY(p: Double): Float {
                return ((maxPrice - p) / priceSpan * chartH).toFloat()
            }

            fun slotToX(slot: Int): Float {
                return ((slot - startSlot + 0.5f) * barW)
            }

            // Grid lines & right price labels
            val gridCount = 5
            for (g in 0..gridCount) {
                val ratio = g / gridCount.toFloat()
                val y = ratio * chartH
                drawLine(
                    color = FrvpColors.SurfaceVariant,
                    start = Offset(0f, y),
                    end = Offset(chartW, y),
                    strokeWidth = 1f,
                )
                val p = maxPrice - ratio * priceSpan
                drawContext.canvas.nativeCanvas.drawText(
                    formatChartPrice(p),
                    chartW + 8f,
                    (y + 10f).coerceIn(26f, chartH - 4f),
                    axisTextPaint,
                )
            }

            // Time axis grid & labels
            val timeStep = max(1, (visibleCount / 4f).roundToInt())
            var tIdx = firstVisBar
            while (tIdx <= lastVisBar) {
                val x = slotToX(tIdx)
                if (x in 0f..chartW) {
                    drawLine(
                        color = FrvpColors.SurfaceVariant,
                        start = Offset(x, 0f),
                        end = Offset(x, chartH),
                        strokeWidth = 1f,
                    )
                    val label = NZ_DATE_FMT.format(Instant.ofEpochMilli(klines[tIdx].time))
                    drawContext.canvas.nativeCanvas.drawText(
                        label,
                        (x - 60f).coerceIn(4f, chartW - 140f),
                        chartH + 36f,
                        axisTextPaint,
                    )
                }
                tIdx += timeStep
            }

            // Clip main plot area so candles, trendlines, pivots, and FRVP lines never spill into axes
            clipRect(left = 0f, top = 0f, right = chartW, bottom = chartH) {
                // Candlesticks
                val bodyW = (barW * 0.68f).coerceIn(2f, 26f)
                for (i in firstVisBar..lastVisBar) {
                    val k = klines[i]
                    val x = slotToX(i)
                    val isUp = k.close >= k.open
                    val color = if (isUp) FrvpColors.CandleUp else FrvpColors.CandleDown
                    val yHigh = priceToY(k.high)
                    val yLow = priceToY(k.low)
                    val yOpen = priceToY(k.open)
                    val yClose = priceToY(k.close)

                    drawLine(
                        color = color,
                        start = Offset(x, yHigh),
                        end = Offset(x, yLow),
                        strokeWidth = (barW * 0.14f).coerceIn(1.5f, 3.5f),
                    )
                    val topY = min(yOpen, yClose)
                    val rectH = (kotlin.math.abs(yClose - yOpen)).coerceAtLeast(2f)
                    drawRect(
                        color = color,
                        topLeft = Offset(x - bodyW / 2f, topY),
                        size = Size(bodyW, rectH),
                    )
                }

                // Trendlines (unclamped coordinates inside clipRect so slope stays exact on pan/zoom)
                val timeToSlot = HashMap<Long, Int>(displayGrid.size)
                displayGrid.forEachIndexed { idx, t -> timeToSlot[t] = idx }

                for (tf in Timeframe.entries) {
                    val tl = trendlines[tf] ?: continue
                    val strokeW = when (tf) {
                        Timeframe.TF_4H -> 2.5f
                        Timeframe.TF_1D -> 4.0f
                        Timeframe.TF_1W -> 5.5f
                    }
                    if (layers.isUpperVisible(tf) && tl.upper != null && tl.upper.points.size >= 2) {
                        drawTrendlinePath(
                            points = tl.upper.points.mapNotNull { pt ->
                                timeToSlot[pt.time]?.let { slot -> Offset(slotToX(slot), priceToY(pt.value)) }
                            },
                            color = when (tf) {
                                Timeframe.TF_4H -> FrvpColors.Tf4hUpper
                                Timeframe.TF_1D -> FrvpColors.Tf1dUpper
                                Timeframe.TF_1W -> FrvpColors.Tf1wUpper
                            },
                            strokeWidth = strokeW,
                        )
                    }
                    if (layers.isLowerVisible(tf) && tl.lower != null && tl.lower.points.size >= 2) {
                        drawTrendlinePath(
                            points = tl.lower.points.mapNotNull { pt ->
                                timeToSlot[pt.time]?.let { slot -> Offset(slotToX(slot), priceToY(pt.value)) }
                            },
                            color = when (tf) {
                                Timeframe.TF_4H -> FrvpColors.Tf4hLower
                                Timeframe.TF_1D -> FrvpColors.Tf1dLower
                                Timeframe.TF_1W -> FrvpColors.Tf1wLower
                            },
                            strokeWidth = strokeW,
                        )
                    }
                }

                // Pivot markers on display timeframe
                if (layers.showPivots) {
                    val pivots = trendlines[displayTf]?.pivots.orEmpty()
                    for (p in pivots) {
                        val slot = timeToSlot[p.time] ?: continue
                        if (slot < firstVisBar || slot > lastVisBar) continue
                        val x = slotToX(slot)
                        if (p.type == PivotType.H) {
                            val y = (priceToY(p.price) - 14f).coerceAtLeast(24f)
                            markerTextPaint.color = android.graphics.Color.parseColor("#F85149")
                            drawContext.canvas.nativeCanvas.drawText("▼H", x, y, markerTextPaint)
                        } else {
                            val y = (priceToY(p.price) + 28f).coerceAtMost(chartH - 6f)
                            markerTextPaint.color = android.graphics.Color.parseColor("#3FB950")
                            drawContext.canvas.nativeCanvas.drawText("▲L", x, y, markerTextPaint)
                        }
                    }
                }

                // Crosshair
                crosshairIdx?.let { cIdx ->
                    if (cIdx in klines.indices) {
                        val x = slotToX(cIdx)
                        val y = priceToY(klines[cIdx].close).coerceIn(0f, chartH)
                        if (x in 0f..chartW) {
                            val dash = PathEffect.dashPathEffect(floatArrayOf(10f, 8f))
                            drawLine(FrvpColors.TextSecondary, Offset(x, 0f), Offset(x, chartH), 1.5f, pathEffect = dash)
                            drawLine(FrvpColors.TextSecondary, Offset(0f, y), Offset(chartW, y), 1.5f, pathEffect = dash)
                        }
                    }
                }
            }

            // FRVP horizontal price lines + right-axis price tags
            for (tf in Timeframe.entries) {
                if (!layers.isFrvpVisible(tf)) continue
                val snap = frvp[tf] ?: continue
                val lineColor = when (tf) {
                    Timeframe.TF_4H -> FrvpColors.Frvp4h
                    Timeframe.TF_1D -> FrvpColors.Frvp1d
                    Timeframe.TF_1W -> FrvpColors.Frvp1w
                }
                val tfTag = tf.displayLabel
                drawFrvpLine(snap.vah, "$tfTag VAH", lineColor, 2f, dashed = true, chartW, chartH, ::priceToY, tagTextPaint)
                drawFrvpLine(snap.poc, "$tfTag POC", lineColor, 3.5f, dashed = false, chartW, chartH, ::priceToY, tagTextPaint)
                drawFrvpLine(snap.valueAreaLow, "$tfTag VAL", lineColor, 2f, dashed = true, chartW, chartH, ::priceToY, tagTextPaint)
                if (layers.showFrvpHL) {
                    drawFrvpLine(snap.top, "$tfTag ${snap.highStrength.firstOrNull() ?: 'W'}H", lineColor.copy(alpha = 0.7f), 1.8f, dashed = true, chartW, chartH, ::priceToY, tagTextPaint)
                    drawFrvpLine(snap.bottom, "$tfTag ${snap.lowStrength.firstOrNull() ?: 'W'}L", lineColor.copy(alpha = 0.7f), 1.8f, dashed = true, chartW, chartH, ::priceToY, tagTextPaint)
                }
            }

            // Borders
            drawLine(FrvpColors.Border, Offset(chartW, 0f), Offset(chartW, chartH), 1.5f)
            drawLine(FrvpColors.Border, Offset(0f, chartH), Offset(size.width, chartH), 1.5f)
        }

        // OHLCV HUD when inspecting
        crosshairIdx?.let { cIdx ->
            klines.getOrNull(cIdx)?.let { k ->
                Column(
                    modifier = Modifier
                        .align(Alignment.TopStart)
                        .padding(8.dp)
                        .background(FrvpColors.Surface.copy(alpha = 0.9f), RoundedCornerShape(6.dp))
                        .padding(horizontal = 8.dp, vertical = 4.dp)
                ) {
                    Text(
                        text = "${NZ_FULL_FMT.format(Instant.ofEpochMilli(k.time))} NZT",
                        color = FrvpColors.Accent,
                        fontSize = 11.sp,
                        fontFamily = FontFamily.Monospace,
                    )
                    Text(
                        text = "O:${formatChartPrice(k.open)} H:${formatChartPrice(k.high)} L:${formatChartPrice(k.low)} C:${formatChartPrice(k.close)}",
                        color = FrvpColors.TextPrimary,
                        fontSize = 11.sp,
                        fontFamily = FontFamily.Monospace,
                    )
                }
            }
        }
    }
}

private fun DrawScope.drawTrendlinePath(
    points: List<Offset>,
    color: Color,
    strokeWidth: Float,
) {
    if (points.size < 2) return
    val path = Path()
    points.forEachIndexed { idx, pt ->
        if (idx == 0) path.moveTo(pt.x, pt.y) else path.lineTo(pt.x, pt.y)
    }
    drawPath(
        path = path,
        color = color,
        style = androidx.compose.ui.graphics.drawscope.Stroke(width = strokeWidth),
    )
}

private fun DrawScope.drawFrvpLine(
    price: Double,
    label: String,
    color: Color,
    strokeWidth: Float,
    dashed: Boolean,
    chartW: Float,
    chartH: Float,
    priceToY: (Double) -> Float,
    tagPaint: Paint,
) {
    val y = priceToY(price)
    if (y < 0f || y > chartH) return
    drawLine(
        color = color,
        start = Offset(0f, y),
        end = Offset(chartW, y),
        strokeWidth = strokeWidth,
        pathEffect = if (dashed) PathEffect.dashPathEffect(floatArrayOf(12f, 8f)) else null,
    )
    val tagH = 28f
    val tagY = (y - tagH / 2f).coerceIn(0f, chartH - tagH)
    drawRect(
        color = color,
        topLeft = Offset(chartW + 2f, tagY),
        size = Size(146f, tagH),
    )
    drawContext.canvas.nativeCanvas.drawText(
        "$label ${formatChartPrice(price)}",
        chartW + 6f,
        tagY + 21f,
        tagPaint,
    )
}

private fun formatChartPrice(v: Double): String {
    return when {
        v >= 1000 -> String.format(Locale.US, "%.0f", v)
        v >= 10 -> String.format(Locale.US, "%.2f", v)
        else -> String.format(Locale.US, "%.4f", v)
    }
}
