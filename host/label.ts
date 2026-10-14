/**
 * 一行标签：从一段多行文本截出展示用的摘要。
 *
 * 两个消费者共用同一条规则——`run_program` 的 job 标签（`host/job-runner.ts` 的 `programLabel`）
 * 与 `dispatchsubagent` 的派发标签（`host/subagent-binding.ts`）。两者都只有"一段文本"可依、
 * 都被下游要求非空、都只要一行，所以规则只该有一份（仓库的"平行值优先对称"）。
 * @module dsh-execution-engine/label
 */

/**
 * 标签上限。两个消费者都是展示用的一行摘要：job 的那条进状态行，子 agent 的那条进子会话目录，
 * 太长都会污染它们。
 */
export const LABEL_MAX_LENGTH = 80

/**
 * 取第一行非空内容，折叠空白，超长截断。
 * @param text - 源文本；可以是多行的。
 * @param fallback - 整段都是空白时的回落值。下游（job 注册表、子 agent 目录）都拒绝空标签，
 *   所以调用方必须给一个非空值。
 * @returns 非空的一行标签，至多 {@link LABEL_MAX_LENGTH} 个字符；截断时以省略号结尾。
 */
export function firstLineLabel(text: string, fallback: string): string {
  const first = text.split(/\r?\n/u).find(line => line.trim().length > 0)
  const collapsed = first === undefined ? '' : first.trim().replace(/\s+/gu, ' ')
  if (collapsed.length === 0) return fallback
  return collapsed.length <= LABEL_MAX_LENGTH ? collapsed : `${collapsed.slice(0, LABEL_MAX_LENGTH - 1)}…`
}
