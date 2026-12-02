import { defineStore } from 'pinia'
import { computed, ref, shallowRef, type Ref } from 'vue'
import { DEFAULT_CATEGORY_COLOR, normalizeCategoryColor } from '@/domain/color'
import { startOfToday } from '@/domain/date'
import { fromSnapshot, toSnapshot, validateSnapshot, emptySnapshot } from '@/domain/snapshot'
import {
  createSubtask,
  liveSubs,
  markDeleted,
  newUid,
  recalcUp,
  repairSnapshotTasks,
  showInToday,
  sortTopByPriority,
  todayStats,
} from '@/domain/taskTree'
import { scheduleSave } from '@/services/persistence'
import { useSettingsStore } from './settings'
import type { AppSettings, Category, Priority, SnapshotV2, TaskNode } from '@/domain/types'
import { DEFAULT_SETTINGS } from '@/constants/tokens'

/**
 * 分类写入的模块级纯逻辑：直接接收 store 的响应式 ref，不依赖 store 实例上的方法。
 * 这样即使运行中的应用持有的是旧 store 实例（HMR 保留了旧实例、没有新加的 action），
 * 组件也能通过 storeToRefs 拿到这些**一直存在**的 ref 完成保存，避免 "addCategories is not a function"。
 */
export interface CategoryCtx {
  categories: Ref<Category[]>
  root: Ref<TaskNode[]>
  snapshot: Ref<SnapshotV2>
  revision: Ref<number>
  deviceId: Ref<string>
  dirty: Ref<boolean>
}

export function commitCategories(ctx: CategoryCtx, inputs: Array<{ name: string; color: string }>): number {
  // 重名判断只针对「仍可见」的分类：墓碑（已删除）分类名可被复用，不阻塞重建同名分类
  const existing = new Set(ctx.categories.value.filter((c) => c.deletedAt === null).map((c) => c.name))
  const now = Date.now()
  let added = 0
  for (const input of inputs) {
    const name = input.name.trim()
    if (!name || existing.has(name)) continue
    existing.add(name)
    ctx.categories.value.push({
      name,
      color: normalizeCategoryColor(input.color),
      // 墓碑仍占位可能导致数组长度虚高，故基于可见分类个数计算 sortOrder
      sortOrder: ctx.categories.value.filter((c) => c.deletedAt === null).length,
      updatedAt: now,
      deletedAt: null,
    })
    added += 1
  }
  if (added) {
    ctx.revision.value += 1
    ctx.snapshot.value = toSnapshot(ctx.root.value, ctx.categories.value, {
      revision: ctx.revision.value,
      exportedAt: now,
      deviceId: ctx.deviceId.value,
      lastSyncAt: ctx.snapshot.value.lastSyncAt,
    })
    ctx.dirty.value = true
    scheduleSave(ctx.snapshot.value)
  }
  return added
}

/**
 * 编辑分类：改名 + 改色。任务按「分类名」关联，故改名时必须把所有引用旧名的任务
 * （顶级 + 子任务，含已完成/墓碑）同步迁移，否则会留下孤儿分类。返回是否成功及原因。
 */
export function editCategory(
  ctx: CategoryCtx,
  oldName: string,
  nextName: string,
  color: string,
): { ok: boolean; reason?: string } {
  const name = nextName.trim()
  if (!name) return { ok: false, reason: '分类名称不能为空' }
  const target = ctx.categories.value.find((c) => c.name === oldName)
  if (!target) return { ok: false, reason: '分类不存在' }
  if (name !== oldName && ctx.categories.value.some((c) => c.name === name && c.deletedAt === null)) {
    return { ok: false, reason: `分类「${name}」已存在` }
  }

  const now = Date.now()
  target.name = name
  target.color = normalizeCategoryColor(color)
  target.updatedAt = now

  if (name !== oldName) {
    const walk = (nodes: TaskNode[]) => {
      for (const n of nodes) {
        if (n.category === oldName) n.category = name
        walk(n.subs ?? [])
      }
    }
    walk(ctx.root.value)
    ctx.root.value = [...ctx.root.value]
  }

  ctx.revision.value += 1
  ctx.snapshot.value = toSnapshot(ctx.root.value, ctx.categories.value, {
    revision: ctx.revision.value,
    exportedAt: now,
    deviceId: ctx.deviceId.value,
    lastSyncAt: ctx.snapshot.value.lastSyncAt,
  })
  ctx.dirty.value = true
  scheduleSave(ctx.snapshot.value)
  return { ok: true }
}

export const useTaskStore = defineStore('tasks', () => {
  const snapshot = ref<SnapshotV2>(emptySnapshot())
  const root = ref<TaskNode[]>([])
  const index = shallowRef<Map<string, TaskNode>>(new Map())
  const categories = ref<Category[]>([])
  const filter = ref('all')
  const collapsed = ref<Record<string, boolean>>({})
  const inlineEditFor = ref<string | null>(null)
  const inlineSubFor = ref<string | null>(null)
  const today = ref(startOfToday())
  /** 今日列表的优先级排序开关（本地偏好，持久化在 settings.json）。 */
  const sortByPriority = ref(false)
  const deviceId = ref('doit-desktop')
  const revision = ref(0)
  const dirty = ref(false)

  /** 顶栏进度环：恒按「今日全部」口径，与筛选解耦。 */
  const todayNodes = computed(() => root.value.filter((n) => showInToday(n, 'all', today.value)))
  const stats = computed(() => todayStats(root.value, today.value))
  const visibleNodes = computed(() =>
    sortTopByPriority(root.value.filter((n) => showInToday(n, filter.value, today.value)), sortByPriority.value),
  )
  const currentCategory = computed(() => (filter.value === 'all' ? visibleCategories.value[0]?.name ?? '' : filter.value))
  /** 供 UI 展示的分类：排除删除墓碑（墓碑仅存在于快照契约，用于跨端同步合并识别删除）。 */
  const visibleCategories = computed(() => categories.value.filter((c) => c.deletedAt === null))
  /**
   * 完成态主色（对勾圆圈、长按进度填充、子任务进度环统一使用）：
   * 选中某个分类时跟随该分类颜色；「全部」或无匹配分类时回退薄荷绿。
   * 设置页已移除「完成进度风格」色板，颜色只由当前分类决定。
   */
  const doneColor = computed(() => {
    if (filter.value === 'all') return DEFAULT_CATEGORY_COLOR
    const cat = visibleCategories.value.find((c) => c.name === filter.value)
    return normalizeCategoryColor(cat?.color)
  })

  function rebuildIndex(): void {
    // 用 root 响应式树里的代理节点填充索引：index 是 shallowRef，若存原始对象，
    // 通过 index 改字段不会触发 Vue 依赖追踪（添加/删除子任务后视图不刷新）。
    const map = new Map<string, TaskNode>()
    const walk = (nodes: TaskNode[]) => {
      for (const n of nodes) {
        map.set(n.uid, n)                 // n 来自 root.value（代理数组）→ 响应式代理
        walk(n.subs ?? [])
      }
    }
    walk(root.value)
    index.value = map
  }

  /**
   * 从 root 响应式树里取节点（Vue ref 深层代理），供所有「修改」操作使用。
   * 关键：index 是 shallowRef，存的是未代理的原始对象；改原始对象不会触发 Vue 依赖追踪，
   * 导致「数据已写入 but 视图不刷新」（典型症状：添加子任务要切 tab 才显示）。
   * 只读/纯逻辑（recalcUp 等）仍可用 index，这里只服务需要触发响应的 mutate 路径。
   */
  function mutableNode(uid: string): TaskNode | undefined {
    const walk = (nodes: TaskNode[]): TaskNode | undefined => {
      for (const n of nodes) {
        if (n.uid === uid) return n
        const hit = walk(n.subs ?? [])
        if (hit) return hit
      }
      return undefined
    }
    return walk(root.value)
  }

  function load(input: SnapshotV2): void {
    const check = validateSnapshot(input)
    // 历史数据里删子任务没重算父任务时会留下"子任务全完成、父任务未完成"的脏状态，
    // 载入与同步合并后统一自愈，避免父任务永远卡在未完成。
    const healed = repairSnapshotTasks(check.ok ? input : emptySnapshot(), today.value)
    const safe = healed.snapshot
    const parsed = fromSnapshot(safe)
    root.value = parsed.root
    categories.value = parsed.categories
    snapshot.value = safe
    revision.value = safe.revision
    deviceId.value = safe.deviceId
    dirty.value = false
    inlineEditFor.value = null
    inlineSubFor.value = null
    rebuildIndex()
    // 有自愈（父任务完成态 / 子任务分类对齐）时补一次落盘：否则修正只存在内存，
    // 下一次同步会把脏分类推给手机端。dirty 仍为 false（本地已是正确数据）。
    if (healed.changed > 0) scheduleSave(safe)
  }

  /** 统一写入链：改树 → toSnapshot → 防抖落盘 → dirty。组件不得直接改 Task 字段。 */
  function touch(): void {
    revision.value += 1
    snapshot.value = toSnapshot(root.value, categories.value, {
      revision: revision.value,
      exportedAt: Date.now(),
      deviceId: deviceId.value,
      lastSyncAt: snapshot.value.lastSyncAt,
    })
    dirty.value = true
    scheduleSave(snapshot.value)
  }

  function nowStamp(): number {
    return Date.now()
  }

  function createTop(title: string, category: string, priority: Priority = 0): void {
    const now = nowStamp()
    const node: TaskNode = {
      uid: newUid(),
      parentUid: null,
      title: title.trim(),
      category,
      priority,
      done: false,
      completedAt: null,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      depth: 0,
      sortOrder: -1,
      subs: [],
    }
    root.value = [node, ...root.value]
    index.value.set(node.uid, root.value[0])   // 存响应式代理，与 root 树共享引用
    touch()
  }

  function expandAncestors(uid: string): void {
    let cur = index.value.get(uid)
    while (cur?.parentUid) {
      collapsed.value = { ...collapsed.value, [cur.parentUid]: false }
      cur = index.value.get(cur.parentUid)
    }
  }

  /** 新建子任务：继承父分类/优先级、unshift 倒序置顶、自动展开祖先链。
   *  已完成父任务一律禁止添加子任务（两端契约：已完成任务不提供编辑/子任务入口），
   *  否则 recalcUp 会把父任务翻回未完成。 */
  function createSub(parentUid: string, title: string): void {
    const parent = mutableNode(parentUid)          // 必须取响应式代理，否则 subs 变更不触发视图
    if (!parent || !title.trim() || parent.done) return
    const child = createSubtask(parent, title.trim(), nowStamp())
    parent.subs = [child, ...parent.subs]
    index.value.set(child.uid, parent.subs[0])   // 取响应式代理，与 root 树共享引用
    root.value = [...root.value]
    expandAncestors(child.uid)
    collapsed.value = { ...collapsed.value, [parentUid]: false }
    recalcUp(child.uid, index.value, today.value)
    touch()
  }

  function rename(uid: string, title: string): void {
    const node = mutableNode(uid)
    if (!node || !title.trim()) return
    node.title = title.trim()
    node.updatedAt = nowStamp()
    root.value = [...root.value]
    touch()
  }

  function setPriority(uid: string, priority: Priority): void {
    const node = mutableNode(uid)
    if (!node) return
    node.priority = priority
    node.updatedAt = nowStamp()
    root.value = [...root.value]
    touch()
  }

  /**
   * 设置顶级任务的分类。子任务分类永远跟随父任务（子任务编辑不提供分类项），
   * 所以这里必须递归同步全部子任务的 category，否则会出现「父任务蓝色、子任务默认绿」的错位，
   * 且子任务分类会作为脏数据被写进快照同步到其它端。
   * 传空串表示「无分类」：清空父任务与全部子任务的分类，任务仍归入「全部」视图。
   */
  function setCategory(uid: string, name: string): void {
    const node = mutableNode(uid)
    if (!node || node.parentUid !== null) return
    node.category = name
    node.updatedAt = nowStamp()
    const stamp = node.updatedAt
    const walk = (kids: TaskNode[]) => {
      for (const kid of kids) {
        if (kid.deletedAt !== null) continue
        kid.category = name
        kid.updatedAt = stamp
        walk(kid.subs ?? [])
      }
    }
    walk(node.subs ?? [])
    root.value = [...root.value]
    touch()
  }

  /** 标记完成（单向）：已完成任务不因再次点击恢复为未完成；含子任务父任务由子任务推导。 */
  function toggleDone(uid: string): void {
    const node = mutableNode(uid)
    if (!node || node.done || liveSubs(node).length > 0) return
    const now = nowStamp()
    node.done = true
    node.completedAt = today.value
    node.updatedAt = now
    recalcUp(uid, index.value, today.value)
    root.value = [...root.value]
    touch()
  }

  function remove(uid: string): void {
    markDeleted(uid, index.value, nowStamp())
    // 删除子任务后剩余子任务可能已全部完成，必须冒起重算父任务（历史 bug：删完不重算）。
    recalcUp(uid, index.value, today.value)
    root.value = [...root.value]
    touch()
  }

  /**
   * 批量新增分类：按名称去重（已存在的跳过），追加到末尾并重排 sortOrder。
   * 一次保存可提交多个分类；写入后走统一 touch() 链即时持久化并刷新视图。
   * 返回实际新增的数量，便于 UI 提示。
   */
  function addCategories(inputs: Array<{ name: string; color: string }>): number {
    return commitCategories(
      { categories, root, snapshot, revision, deviceId, dirty },
      inputs,
    )
  }

  /** 今日待办优先级排序：只影响展示顺序，不写任务快照；偏好落 settings.json。 */
  function setSortByPriority(enabled: boolean): void {
    sortByPriority.value = enabled
  }

  function toggleSortByPriority(): void {
    const next = !sortByPriority.value
    sortByPriority.value = next
    void useSettingsStore().patch({ sortByPriority: next })
  }

  function setFilter(next: string): void {
    // 与原型一致：切换分类即退出内联添加 / 编辑态，避免输入框跨分类残留
    inlineEditFor.value = null
    inlineSubFor.value = null
    filter.value = next
  }

  /** 某个分类下仍存在的任务数（顶级 + 子任务，排除已删除墓碑）。 */
  function categoryTaskCount(name: string): number {
    let count = 0
    const walk = (nodes: TaskNode[]) => {
      for (const n of nodes) {
        if (n.deletedAt === null && n.category === name) count += 1
        walk(n.subs ?? [])
      }
    }
    walk(root.value)
    return count
  }

  /**
   * 删除分类：把所有仍引用该分类且未删除的任务（顶级 + 子任务）的 category 置空（变为无分类），
   * 将分类标记为删除墓碑（deletedAt = now）而非物理移除——墓碑会随快照同步，
   * 使手机端 / 桌面端合并时能识别"已被删除"，避免旧快照把它当新分类复活。
   * 若当前筛的正是该分类则回退到「全部」。返回受影响任务数。
   */
  function removeCategory(name: string): number {
    let affected = 0
    const now = Date.now()
    const walk = (nodes: TaskNode[]) => {
      for (const n of nodes) {
        if (n.deletedAt === null && n.category === name) { n.category = ''; affected += 1 }
        walk(n.subs ?? [])
      }
    }
    walk(root.value)
    // 墓碑式删除：保留分类条目并打删除标记，供同步契约把删除意图传到远端/其它设备
    categories.value = categories.value.map((c) =>
      c.name === name && c.deletedAt === null ? { ...c, deletedAt: now, updatedAt: now } : c)
    if (filter.value === name) filter.value = 'all'
    root.value = [...root.value]
    touch()
    return affected
  }

  function toggleCollapsed(uid: string): void {
    collapsed.value = { ...collapsed.value, [uid]: !collapsed.value[uid] }
  }

  function markClean(): void {
    dirty.value = false
  }

  function refreshToday(): void {
    today.value = startOfToday()
  }

  function resetToSeed(seed: SnapshotV2, settings: AppSettings = DEFAULT_SETTINGS): void {
    void settings
    load(seed)
  }

  function toSnapshotValue(): SnapshotV2 {
    return snapshot.value
  }

  /** 某个分类下未完成的顶级待办数：只统计顶级任务（不含子任务），排除已完成与已删除墓碑。 */
  function categoryOpenCount(name: string): number {
    let count = 0
    for (const n of root.value) {
      if (n.deletedAt === null && n.category === name && !n.done) count += 1
    }
    return count
  }

  return {
    snapshot, root, index, categories, visibleCategories, filter, collapsed, inlineEditFor, inlineSubFor,
    today, deviceId, revision, dirty, sortByPriority,
    todayNodes, stats, visibleNodes, currentCategory, doneColor,
    load, createTop, createSub, rename, setPriority, setCategory, toggleDone, remove, addCategories,
    setFilter, setSortByPriority, toggleSortByPriority, toggleCollapsed, markClean, refreshToday, resetToSeed, toSnapshotValue,
    categoryTaskCount, categoryOpenCount, removeCategory,
  }
})
