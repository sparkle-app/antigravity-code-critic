# Antigravity Code Critic (Code Quality Gate)

Автоматический независимый аудит кода для **Antigravity**: после завершения всех правок по задаче (перед ответом пользователю и/или перед коммитом) агент строит детерминированную карту влияния диффа (`impact_map_cli.mjs`) и проверяет изменения через изолированного read-only субагента-критика (`code-critic-subagent`) до вердикта `PASS` (максимум 3 итерации).

## Чем это полезно на практике

У агента-автора за несколько шагов работы возникает «туннельное зрение». Изолированный критик в чистой сессии получает `git diff` + `IMPACT_REPORT` (карта потребителей, сбросов и рисков), проверяет реальные файлы (`caller`/`callee`) и предупреждает о доказанных проблемах взаимодействия:

* **Кросс-файловые рассинхроны:** обновлён дефолт или режим в одном модуле, но забыта проверка/сброс/подпись в другом (`settings`, `reset*`, `clear*`, `export*`).
* **Контракты границ и симметрия отказов:** валидация на входе не совпадает с требованиями обработчика; отсутствующее опциональное поле роняет весь пайплайн.
* **Краевые кейсы и математика:** `NaN`/`0`/`null`, искажение наклона при клэмпинге координат, обрезка подписей, ложное срабатывание подстрок/регулярок.
* **Безопасность и слои:** XSS/`innerHTML`, инъекции, `race condition` в `async`/воркерах, перекрытие уведомлений модалкой `<dialog>` Top-Layer.
* **Ноль вкусовщины:** строгий запрет на комментарии про стиль, нейминг и «идеальный рефакторинг». В бенчмарке из 21 прогона получено **`0%` ложных срабатываний**.

> 📊 **Подробный бенчмарк:** [Выбор модели и A/B-эффект `IMPACT_REPORT`](docs/code-critic-benchmark.md) — 21 слепой прогон на 3 реальных диффах (JS + Rust + HTML): `Gemini Helium (High)` с `IMPACT_REPORT` нашёл **`24 / 30` (`80%`)** подтверждённых багов (включая `7 / 7` на свежем `HEAD`) при **`0` ложных срабатываний**.

### Честные ограничения

* **Не заменяет рантайм-тесты:** статический критик не может поймать поведенческие сбои внешних API/LLM на реальных данных (например, странную реакцию конкретной модели на `temperature: 0`).
* **Не запускается на каждую мелочь:** правило намеренно пропускает правки текстов, документации, чистый CSS (для него есть [UI Visual Critic](https://github.com/sparkle-app/antigravity-ui-visual-critic)) и 1–5 строчные правки, а на крупных задачах срабатывает **один раз перед финалом / коммитом**, а не после каждого файла.
* **Жёсткий лимит 3 итерации:** если за 3 прохода `PASS` не достигнут, цикл останавливается и показывает финальный отчёт человеку.

## Пример работы

<details>
<summary>Показать реальный пример: <code>IMPACT_REPORT</code> → <code>VERDICT</code> субагента</summary>

**1. Детерминированная карта влияния (`impact_map_cli.mjs`):**

```text
IMPACT_REPORT (детерминированная карта влияния диффа):
- Значимых изменённых файлов: 6 (отфильтровано шума: 1 version-bump, 0 бинарников/сэмплов/lock)
- Изменённые файлы с логикой:
  * frontend/css/main.css (+33 / -48)
  * frontend/index.html (+29 / -35)
  * frontend/js/charts.js (+128 / -17)
  * frontend/js/svg_charts.js (+206 / -17)

### 1. Blast Radius (внешние потребители изменённых функций/ключей/событий)
- fn `renderUnitsChange` (изменён в frontend/js/charts.js) → используется в: frontend/js/dashboard_view.js:4000
- fn `renderElasticityGridSvg` (изменён в frontend/js/svg_charts.js) → используется в: frontend/js/charts.js:704

### 2. Целостность DOM / Контрактов
- [FAIL] Удалённый из разметки ID остался в коде: #chart-marg-change still referenced in: frontend/css/main.css

### 4. Радар рисков в добавленных строках (Risk Radar)
- Number formatting (check year/NaN/null): frontend/js/charts.js:31, frontend/js/charts.js:40 ... (+4 more)
```

**2. Вердикт изолированного критика (`code-critic-subagent`):**

```text
VERDICT: NEEDS_FIXES
DEFECTS: CRITICAL=0 | MAJOR=2 | MINOR=2

- [MAJOR-1] Независимое обрезание X и Y у линии OLS искажает наклон графика
  - Где: frontend/js/svg_charts.js:1544-1549 (связано с frontend/js/charts.js:666)
  - Сценарий поломки: Q(minP) > xMax → clampX и clampY зажимают концы отрезка независимо → линия тренда поворачивается и расходится с коэффициентом E.
  - Как исправить: клипать отрезок по прямоугольнику графика с сохранением наклона (или через <clipPath>).

- [MINOR-1] Осиротевший CSS-селектор #chart-marg-change после удаления элемента из DOM
  - Где: frontend/css/main.css:9147 (подтверждено IMPACT_REPORT §2)
  - Как исправить: удалить #chart-marg-change из селектора.
```

</details>

## Состав пакета

| Файл | Назначение |
| :--- | :--- |
| `src/agents/code-critic-subagent.md` | Универсальный read-only субагент-критик (6 сценариев взаимодействия, правило доказанного дефекта, вердикт `PASS` / `NEEDS_FIXES`) |
| `src/rules/code-critic-subagent-rule.md` | Глобальное правило `trigger: always_on`: запуск 1 раз перед сдачей/коммитом, умный фильтр шума, дефолт `Gemini Helium (High)`, лимит 3 итерации |
| `src/tools/impact_map_cli.mjs` | Автономный локальный Node.js CLI-анализатор карты влияния (`Blast Radius`, симметрия сбросов, DOM/контракты, `Risk Radar`; 0 внешних зависимостей) |

> **Требования:** для автоматического расчёта `IMPACT_REPORT` требуется **Node.js 18+** (внешние npm-пакеты не нужны). Если Node.js недоступен, агент автоматически проведёт аудит по `git diff` и уведомит об этом пользователя.

---

## Быстрая установка и обновление

Повторный запуск команды установки автоматически обновляет все 3 файла до последней версии.

### Windows (PowerShell)

**Глобально (для всех проектов):**
```powershell
irm https://raw.githubusercontent.com/sparkle-app/antigravity-code-critic/main/install.ps1 | iex
```

**Локально (только в текущий проект, папка `.agent/`):**
```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/sparkle-app/antigravity-code-critic/main/install.ps1))) -Local
```

### macOS / Linux (Bash)

**Глобально (для всех проектов):**
```bash
curl -fsSL https://raw.githubusercontent.com/sparkle-app/antigravity-code-critic/main/install.sh | bash
```

**Локально (только в текущий проект, папка `.agent/`):**
```bash
curl -fsSL https://raw.githubusercontent.com/sparkle-app/antigravity-code-critic/main/install.sh | bash -s -- --local
```

---

## Удаление

Скрипт удаляет строго 3 файла этого пакета и не затрагивает остальные ваши правила и агенты.

### Windows (PowerShell)

```powershell
# Глобально
irm https://raw.githubusercontent.com/sparkle-app/antigravity-code-critic/main/uninstall.ps1 | iex

# Локально из текущего проекта (.agent/)
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/sparkle-app/antigravity-code-critic/main/uninstall.ps1))) -Local
```

### macOS / Linux (Bash)

```bash
# Глобально
curl -fsSL https://raw.githubusercontent.com/sparkle-app/antigravity-code-critic/main/uninstall.sh | bash

# Локально из текущего проекта (.agent/)
curl -fsSL https://raw.githubusercontent.com/sparkle-app/antigravity-code-critic/main/uninstall.sh | bash -s -- --local
```

---

## Куда устанавливаются файлы

* **Глобально:**
  * Субагент: `~/.gemini/config/agents/code-critic-subagent.md`
  * Правило: `~/.gemini/config/rules/code-critic-subagent-rule.md`
  * CLI-анализатор: `~/.gemini/antigravity/tools/impact_map_cli.mjs`
* **Локально (`-Local` / `--local`):**
  * `.agent/agents/code-critic-subagent.md`
  * `.agent/rules/code-critic-subagent-rule.md`
  * `.agent/tools/impact_map_cli.mjs`

> Скрипт установки автоматически подставляет корректный путь к локальному `impact_map_cli.mjs` в файл правила вместо плейсхолдера `{{IMPACT_CLI_PATH}}`.

## Ручной запуск `impact_map_cli.mjs`

```bash
git diff HEAD --output=/tmp/changes.patch
node ~/.gemini/antigravity/tools/impact_map_cli.mjs . /tmp/changes.patch
```

### Опциональная настройка под проект (`.impactmaprc.json`)

В корне целевого репозитория можно положить необязательный файл `.impactmaprc.json`, чтобы расширить правила `impact_map_cli.mjs` без правки глобального скрипта:

```json
{
  "ignoreDirs": ["generated", "storybook-static"],
  "extraNoisePaths": ["^assets/samples/.*\\.(csv|xlsx|json)$"],
  "extraStateRoots": ["appState", "biState"],
  "extraRiskPatterns": [
    {
      "id": "CUSTOM_API",
      "label": "External API call (check timeout & retry)",
      "pattern": "\\bapiClient\\.(get|post)\\(",
      "flags": "i"
    }
  ]
}
```

## Проверка после установки

1. В Antigravity откройте **Customizations → Installed → Rules** — должно появиться правило `code-critic-subagent-rule` с пометкой `Global` (или `Workspace` при локальной установке).
2. Проверьте список кастомных агентов (**Customizations** или `/agents`) — в нём должен появиться `code-critic-subagent`.
3. Для автономного прогона переведите запуск субагентов в режим **Always Proceed**.
