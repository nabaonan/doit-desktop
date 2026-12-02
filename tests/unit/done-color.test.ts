import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useTaskStore } from '@/stores/tasks'
import { DEFAULT_CATEGORY_COLOR } from '@/domain/color'

const NOW = 1_700_000_000_000

function seed() {
  const store = useTaskStore()
  store.load({
    version: 2, revision: 1, exportedAt: NOW, deviceId: 't', lastSyncAt: null,
    categories: [
      { name: '工作', color: '#5AA9E6', sortOrder: 0, updatedAt: NOW, deletedAt: null },
      { name: '生活', color: '#F2A65A', sortOrder: 1, updatedAt: NOW, deletedAt: null },
      { name: '空色', color: '', sortOrder: 2, updatedAt: NOW, deletedAt: null },
      // 墓碑分类不应参与选中色匹配
      { name: '已删', color: '#FF0000', sortOrder: 3, updatedAt: NOW, deletedAt: NOW },
    ],
    tasks: [
      { uid: 'a', parentUid: null, title: 'A', category: '工作', priority: 0, done: false, completedAt: null, createdAt: NOW, updatedAt: NOW, deletedAt: null, depth: 0, sortOrder: 0 },
    ],
  })
  return store
}

describe('doneColor：完成态主色跟随当前选中分类', () => {
  beforeEach(() => setActivePinia(createPinia()))

  it('「全部」时回退默认分类色', () => {
    const store = seed()
    store.setFilter('all')
    expect(store.doneColor).toBe(DEFAULT_CATEGORY_COLOR)
  })

  it('选中某分类时取该分类颜色', () => {
    const store = seed()
    store.setFilter('生活')
    expect(store.doneColor).toBe('#F2A65A')
  })

  it('选中分类颜色为空时回退默认色（不返回空串）', () => {
    const store = seed()
    store.setFilter('空色')
    expect(store.doneColor).toBe(DEFAULT_CATEGORY_COLOR)
  })

  it('选中已被墓碑删除的分类时回退默认色（墓碑不参与匹配）', () => {
    const store = seed()
    store.setFilter('已删')
    expect(store.doneColor).toBe(DEFAULT_CATEGORY_COLOR)
  })
})