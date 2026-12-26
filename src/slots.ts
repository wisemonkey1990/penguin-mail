import { create } from 'zustand'

/**
 * 标题栏里留给别的组件用的两个空位：通讯录把搜索框放进 search，阅读区把邮件操作放进 tools。
 * 状态仍留在各自的组件里，只是用 portal 画到标题栏上。
 */
export const useSlots = create<{ search: HTMLElement | null; tools: HTMLElement | null }>(() => ({ search: null, tools: null }))

export const searchSlot = (search: HTMLElement | null) => useSlots.setState({ search })
export const toolsSlot = (tools: HTMLElement | null) => useSlots.setState({ tools })
