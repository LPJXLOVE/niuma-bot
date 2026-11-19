'use client';
import { createContext, useContext } from 'react';

/** 当前登录的账号 ID（区分「我」和团队里其他人发的消息） */
export const MeContext = createContext<string | null>(null);
export const useMe = () => useContext(MeContext);

export const TeamIdContext = createContext('openbot');
