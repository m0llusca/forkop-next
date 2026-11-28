# Статус фоновых задач в «Серверах»

Vitest с имитированными RPC-ответами подтвердил, что ожидание проверки
задержки теряло прогресс и завершалось через 30 секунд, хотя задача всё ещё
работала. Отдельная проверка показала, что ожидание обновления подписок
пропускало стадии, переданные роутером.

После правки проверка задержки принимает счётчики от того же задания после
30 секунд, а обновление подписки показывает переданный этап. Контроллер
подтверждает получение результата только после терминального ответа.
При потере ответа можно повторить проверку статуса того же задания.

Тесты контроллера используют DOM и проверяют восстановление состояния после
перехода между вкладками, отображение стадии подписки при закрытом меню
действий и сохранение прежних замеров при ошибке загрузки списка.
Порядок записей в снимке больше не определяет, какой результат виден.
Устаревший ответ не стирает прогресс новой задачи, а периодический снимок
не отменяет возможность вручную перепроверить прерванное наблюдение.
Эти проверки используют синтетические данные и выполняются без роутера.
<!-- Hallmark · P4 H4 E4 S5 R5 V3 -->

## Responsive and interrupted views

- Monitoring RED. A silent or failed WebSocket never switched to RPC. GREEN.
  The transport falls back after five seconds without a valid snapshot or
  immediately on an error. Failed reads retain the last rows with a stale notice
  and disable closing those stale connections.
- Diagnostics RED. A rejected runner left a permanent loading row, and a lost
  status response caused premature acknowledgement. GREEN. The failed check
  settles, the next checks continue, and operation acknowledgement requires a
  confirmed terminal job.
- A terminal component information read exposes a retry and unknown versions
  rather than a permanent loading button.
- Real Chromium with the repository LuCI fixture and synthetic running jobs
  passed at 320, 375, 414 and 768 px. The build phase and actual 3/8 completion
  count were visible. Before the fix, the rules section overflowed the 768 px
  viewport and two open action menus extended beyond it.
