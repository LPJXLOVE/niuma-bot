/** 删除前备份的记录（撤销时用）：谁的、在哪台云电脑、备份了什么。保留 7 天，和云电脑里的回收站一样 */
export const undoKey = (id: string) => `undo:${id}`;
export const UNDO_TTL_SECONDS = 7 * 86_400;
