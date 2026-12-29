# Capsule Panels (`capsule-panels@Custom-Cinnamon`)

Расширение для рабочего стола **Cinnamon 6.x**, которое оформляет непустые зоны выбранных панелей (`_leftBox`, `_centerBox`, `_rightBox`) в аккуратные капсулы у края экрана — без пересборки акторов апплетов, без плавающего режима и без изменения оконных `strut`-резервов.

- **Релиз:** `0.1.8`
- **UUID:** `capsule-panels@Custom-Cinnamon`
- **Репозиторий:** https://github.com/Custom-Cinnamon/capsule-panels-cinnamon
- **Лицензия:** MIT

## Совместимость

- **Целевая платформа:** **Linux Mint 22.3 (Cinnamon 6.x, X11, 64-bit)**.
- В `metadata.json` заявлена поддержка версий Cinnamon: `6.0`, `6.2`, `6.4`, `6.6`, `6.8`, `7.0`, `7.2`.
- Сессия **Wayland** не тестировалась и не является целевой.

## Возможности

- Независимое включение для верхней, нижней, левой и правой панелей.
- Скругление свободных углов капсул с привязкой боковых зон к краю экрана.
- Единая сплошная рамка на всех четырёх гранях каждой непустой капсулы (настройка толщины, цвета и прозрачности).
- Настройка цвета фона, непрозрачности, яркости, контраста и насыщенности.
- Необязательное подмешивание среднего цвета обоев через `GdkPixbuf` с кэшированием (XML-слайдшоу пропускаются).
- Независимый размер шрифта подписей (`6–24 pt`, шаг `0.5 pt`) для левой, центральной и правой зон с сохранением прочих inline-стилей.
- Подавление стандартных hover/active/checked/focus подсветок апплетов.
- Watchdog-таймер и защита от перезаписи стилей темой или другими расширениями (с ограничителем циклов) и чистым откатом при отключении.

## Установка

### Вариант 1: Через ZIP / GitHub Releases

1. Откройте [Releases](https://github.com/Custom-Cinnamon/capsule-panels-cinnamon/releases) и скачайте архив релиза `0.1.8`.
2. Распакуйте архив и скопируйте файлы расширения (`metadata.json`, `extension.js`, `settings-schema.json`, `stylesheet.css`, `README.md`, `LICENSE`) в каталог:

```bash
mkdir -p ~/.local/share/cinnamon/extensions/capsule-panels@Custom-Cinnamon
```

*(Либо распакуйте архив и переместите папку с файлами так, чтобы внутри `~/.local/share/cinnamon/extensions/capsule-panels@Custom-Cinnamon/` сразу лежал `metadata.json`.)*

3. Перезапустите Cinnamon: `Alt + F2` → введите `r` → `Enter`.
4. Включите **Capsule Panels** в «Параметры системы → Расширения».

### Вариант 2: Через `git clone`

```bash
git clone https://github.com/Custom-Cinnamon/capsule-panels-cinnamon.git \
  ~/.local/share/cinnamon/extensions/capsule-panels@Custom-Cinnamon
```

*(Если в корне репозитория используется вложенная папка `capsule-panels@Custom-Cinnamon/`, скопируйте её содержимое в `~/.local/share/cinnamon/extensions/capsule-panels@Custom-Cinnamon/`.)*

После клонирования перезапустите Cinnamon (`Alt + F2` → `r` → `Enter`) и включите **Capsule Panels** в настройках расширений.

## Миграция с тестовой версии (`capsule-panels@test`)

Перед переходом на релизный UUID рекомендуется отключить старую тестовую копию и удалить её каталог:

```bash
rm -rf ~/.local/share/cinnamon/extensions/capsule-panels@test
```

## Отладка

По умолчанию ведение журнала в Looking Glass отключено (`debug-logging: false`). При необходимости включите переключатель **«Журнал [capsule-panels] в Looking Glass»** в настройках расширения — сообщения появятся в Looking Glass (`Alt + F2` → `lg`) и в `~/.xsession-errors` с префиксом `[capsule-panels]`.

## Удаление

Отключите **Capsule Panels** в «Параметры системы → Расширения», затем удалите каталог:

```bash
rm -rf ~/.local/share/cinnamon/extensions/capsule-panels@Custom-Cinnamon
rm -rf ~/.config/cinnamon/spices/capsule-panels@Custom-Cinnamon
```

## Шаблон баг-репорта (для 0.1.8)

Скопируйте и заполните при создании Issue в репозитории:

```markdown
### Версия расширения
- `capsule-panels@Custom-Cinnamon`: `0.1.8`

### Окружение
- ОС: (например, Linux Mint 22.3, 64-bit)
- Версия Cinnamon: (`cinnamon --version`)
- Сессия: X11 / другое
- Тема оболочки (Cinnamon / Desktop):
- Конфигурация панелей: (верх / низ / лево / право, количество мониторов)
- Другие расширения панелей (например, Blur Cinnamon):

### Описание проблемы
- Что произошло:
- Ожидаемое поведение:

### Шаги воспроизведения
1.
2.
3.

### Логи
Включите «Журнал [capsule-panels] в Looking Glass» и приложите строки с `[capsule-panels]` из Looking Glass (`Alt+F2` → `lg`) или `~/.xsession-errors`:
```text
(вставьте логи сюда)
```
```