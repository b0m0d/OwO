use colored::Colorize;
use std::io::{self, IsTerminal};
use std::path::Path;
use unicode_width::{UnicodeWidthChar, UnicodeWidthStr};

pub(crate) const NAME: &str = "OwO Agent";
pub(crate) const ICON: &str = "╰●╯";
pub(crate) const MARK: [&str; 3] = ["●    ●    ●", "╰╮  ╭┴╮  ╭╯", " ╰──╯ ╰──╯ "];
pub(crate) const DEFAULT_MODEL: &str = "默认模型";

const WELCOME_WIDE_COLUMNS: usize = 48;
const WELCOME_MARK_COLUMNS: usize = 15;

pub(crate) fn interactive_output() -> bool {
    io::stdin().is_terminal()
        && io::stdout().is_terminal()
        && std::env::var("TERM").as_deref() != Ok("dumb")
}

/// Keep the end of long labels so the workspace's project directory remains visible.
pub(crate) fn fit_label(text: &str, columns: usize) -> String {
    let line = text.replace(char::is_control, " ");
    if line.width() <= columns {
        return line;
    }
    if columns == 0 {
        return String::new();
    }
    let mut width = 1; // Ellipsis
    let tail = line
        .char_indices()
        .rev()
        .take_while(|(_, ch)| {
            width += ch.width().unwrap_or_default();
            width <= columns
        })
        .last()
        .map_or(line.len(), |(index, _)| index);
    format!("…{}", &line[tail..])
}

pub(crate) fn print_repl_welcome(workspace: &Path, model: Option<&str>, read_only: bool) {
    let columns = crossterm::terminal::size()
        .map_or(79, |(width, _)| usize::from(width))
        .saturating_sub(1);
    let with_mark = columns >= WELCOME_WIDE_COLUMNS;
    let text_columns = if with_mark {
        columns - WELCOME_MARK_COLUMNS
    } else {
        columns
    };
    let workspace = crate::support::display_path(workspace);
    let [title, context, path] = welcome_labels(&workspace, model, read_only, text_columns);

    println!();
    let labels = [title.bold(), context.normal(), path.dimmed()];
    for (mark, label) in MARK.into_iter().zip(labels) {
        if with_mark {
            println!("  {}  {label}", mark.bright_magenta());
        } else {
            println!("{label}");
        }
    }
    println!();

    let indent = if with_mark { "  " } else { "" };
    let hint = [
        "输入任务开始   /help 命令   /sessions 历史",
        "/help 命令   /sessions 历史",
        "/help",
    ]
    .into_iter()
    .find(|hint| hint.width() <= columns.saturating_sub(indent.len()));
    if let Some(hint) = hint {
        println!("{indent}{}\n", hint.dimmed());
    }
}

fn welcome_labels(
    workspace: &str,
    model: Option<&str>,
    read_only: bool,
    columns: usize,
) -> [String; 3] {
    let version = concat!("v", env!("CARGO_PKG_VERSION"));
    let title = format!("{NAME}  {version}");
    let title = if title.width() <= columns {
        title
    } else if NAME.width() <= columns {
        NAME.to_string()
    } else {
        fit_label("OwO", columns)
    };

    let mode = if read_only {
        "plan（只读）"
    } else {
        "build"
    };
    let model_columns = columns.saturating_sub(mode.width() + " · ".width());
    let context = if model_columns > 0 {
        let model = fit_label(model.unwrap_or(DEFAULT_MODEL), model_columns);
        format!("{mode} · {model}")
    } else {
        fit_label(mode, columns)
    };
    [title, context, fit_label(workspace, columns)]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn welcome_fits_narrow_terminals_and_keeps_workspace_and_mode_visible() {
        for columns in [19, 32, 80] {
            let [title, context, path] = welcome_labels(
                r"D:\用户工作区\另一个长目录\OwO",
                Some("model-v4.1"),
                true,
                columns,
            );
            assert!(title.contains("OwO"));
            assert!(context.starts_with("plan（只读）"));
            assert!(path.ends_with(r"\OwO"));
            assert!([title, context, path]
                .iter()
                .all(|line| line.width() <= columns));
        }
        assert!(welcome_labels(".", None, false, 40)[1].contains(DEFAULT_MODEL));
        assert_eq!(fit_label("a\r\nb\u{1b}c", 20), "a  b c");
        assert_eq!(fit_label("目录", 0), "");
    }

    #[test]
    fn mark_keeps_the_same_column_width_on_each_row() {
        assert!(MARK
            .iter()
            .all(|row| row.width() + 4 == WELCOME_MARK_COLUMNS));
    }
}
