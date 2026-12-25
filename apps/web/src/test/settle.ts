import { act } from '@testing-library/react'

/**
 * Дождаться ответов подставного API и отрисовки по ним. TanStack Query сообщает о них через
 * setTimeout: одного `act(async () => {})` мало, и проверка «ничего не появилось» прошла бы раньше
 * ответа.
 */
export const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)))
