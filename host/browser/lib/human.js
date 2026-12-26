/**
 * 生成拟人化的鼠标轨迹与节奏。
 *
 * 行为检测不只看事件是否 isTrusted，还会看点击前的移动是否连续、落点后是否
 * 有短暂停顿。这里只生成数据，不直接发事件，方便单测；调用方负责按 delay 发送。
 */

const clamp = (value, min, max) => Math.min(max, Math.max(min, value))

const unit = rng => clamp(Number(rng()) || 0, 0, 1)

function cubic(a, b, c, d, t) {
  const rest = 1 - t
  return rest * rest * rest * a + 3 * rest * rest * t * b + 3 * rest * t * t * c + t * t * t * d
}

// 按权重把 total 分成整数份，最后一份吃掉舍入误差，保证总和严格等于原值。
function allocate(total, weights) {
  const sum = weights.reduce((acc, weight) => acc + weight, 0) || 1
  let used = 0
  return weights.map((weight, index) => {
    if (index === weights.length - 1) return total - used
    const part = Math.round(total * weight / sum)
    used += part
    return part
  })
}

// 指针已经在目标上时，真实用户仍会有一两下 1–4px 的微动再按下，而不是零位移点击。
function microMoves(target, width, height, rng) {
  const count = 2 + Math.floor(unit(rng) * 5)
  return Array.from({ length: count }, (_, index) => {
    const last = index === count - 1
    const radius = last ? 0 : 1 + unit(rng) * 3
    const angle = unit(rng) * Math.PI * 2
    return {
      x: last ? target.x : clamp(target.x + Math.cos(angle) * radius, 0, width - 1),
      y: last ? target.y : clamp(target.y + Math.sin(angle) * radius, 0, height - 1),
      delay: 8 + Math.round(unit(rng) * 16),
    }
  })
}

/**
 * 从 from 到 to 的鼠标轨迹。
 * @param from - 上一次指针位置；未知时由调用方给一个合理的起点。
 * @param to - 目标坐标（元素中心）。
 * @param bounds - 视口宽高，轨迹始终夹在视口内。
 * @param rng - 随机源，测试可注入。
 * @returns `{ x, y, delay }[]`，delay 是发出该点之前应等待的毫秒数，最后一点精确等于 to。
 */
export function pointerPath(from, to, bounds = {}, rng = Math.random) {
  const width = Math.max(1, Number(bounds.width) || 1)
  const height = Math.max(1, Number(bounds.height) || 1)
  const start = {
    x: clamp(Number(from?.x) || 0, 0, width - 1),
    y: clamp(Number(from?.y) || 0, 0, height - 1),
  }
  const target = {
    x: clamp(Number(to?.x) || 0, 0, width - 1),
    y: clamp(Number(to?.y) || 0, 0, height - 1),
  }
  const dx = target.x - start.x
  const dy = target.y - start.y
  const distance = Math.hypot(dx, dy)
  if (distance < 2) return microMoves(target, width, height, rng)

  const directionX = dx / distance
  const directionY = dy / distance
  // 太靠近边缘时过冲会越界，直接不做修正段。
  const canOvershoot = distance > 80 &&
    target.x > 4 && target.x < width - 5 && target.y > 4 && target.y < height - 5
  const overshoot = canOvershoot ? 1 + unit(rng) * 3 : 0
  const aim = { x: target.x + directionX * overshoot, y: target.y + directionY * overshoot }

  const steps = clamp(Math.round(distance / 28), 14, 40)
  // 垂直于连线的偏移让轨迹不是一条直线；幅度随距离增大但封顶，避免甩出视口。
  const bend = Math.min(60, distance * (0.05 + unit(rng) * 0.07)) * (unit(rng) < 0.5 ? -1 : 1)
  const normalX = -directionY
  const normalY = directionX
  const control1 = {
    x: start.x + (aim.x - start.x) * 0.3 + normalX * bend,
    y: start.y + (aim.y - start.y) * 0.3 + normalY * bend,
  }
  const control2 = {
    x: start.x + (aim.x - start.x) * 0.7 - normalX * bend * 0.6,
    y: start.y + (aim.y - start.y) * 0.7 - normalY * bend * 0.6,
  }

  const points = []
  for (let index = 1; index <= steps; index++) {
    const t = index / steps
    // 先加速后减速；最后一点不做抖动，保证落点准确。
    const eased = t * t * (3 - 2 * t)
    const jitterX = index === steps ? 0 : (unit(rng) - 0.5) * 1.2
    const jitterY = index === steps ? 0 : (unit(rng) - 0.5) * 1.2
    points.push({
      x: clamp(cubic(start.x, control1.x, control2.x, aim.x, eased) + jitterX, 0, width - 1),
      y: clamp(cubic(start.y, control1.y, control2.y, aim.y, eased) + jitterY, 0, height - 1),
      delay: 0,
    })
  }
  if (overshoot > 0) {
    points.push({ x: target.x + directionX * overshoot * 0.35, y: target.y + directionY * overshoot * 0.35, delay: 0 })
    points.push({ x: target.x, y: target.y, delay: 0 })
  } else {
    points[points.length - 1] = { x: target.x, y: target.y, delay: 0 }
  }

  const weights = points.map(() => 0.6 + unit(rng) * 0.8)
  const pauseAt = Math.max(1, Math.min(points.length - 2, Math.floor(points.length * (0.25 + unit(rng) * 0.35))))
  weights[pauseAt] += 2 + unit(rng)
  const duration = Math.min(600, Math.round(clamp(220 + distance * 0.35, 260, 550) * (0.85 + unit(rng) * 0.3)))
  const delays = allocate(duration, weights)
  return points.map((point, index) => ({ ...point, delay: Math.max(0, delays[index]) }))
}

/** 落点后到按下、按下到抬起的两段停顿，毫秒。 */
export function clickDwell(rng = Math.random) {
  return {
    beforePress: 60 + Math.round(unit(rng) * 80),
    hold: 55 + Math.round(unit(rng) * 65),
  }
}

/** 把一次大滚动拆成几段方向一致、带停顿的滚轮事件，总量严格不变。 */
export function wheelSteps(deltaX, deltaY, rng = Math.random) {
  const x = Number.isFinite(deltaX) ? deltaX : 0
  const y = Number.isFinite(deltaY) ? deltaY : 0
  if (x === 0 && y === 0) return []
  const count = clamp(Math.round(Math.max(Math.abs(x), Math.abs(y)) / 120), 3, 6)
  const weights = Array.from({ length: count }, () => 0.6 + unit(rng) * 0.8)
  const xs = allocate(x, weights)
  const ys = allocate(y, weights)
  return xs.map((value, index) => ({
    deltaX: value,
    deltaY: ys[index],
    delay: 25 + Math.round(unit(rng) * 35),
  }))
}
