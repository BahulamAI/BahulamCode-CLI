//! Selection retains transcript rows as the viewport moves.
use ratatui::{
    buffer::{Buffer, Cell},
    layout::{Position, Rect},
    style::{Color, Modifier},
};
use std::collections::BTreeMap;
use unicode_width::UnicodeWidthStr;

pub struct TextSelection {
    pub snapshot: Buffer,
    pub area: Rect,
    pub top: usize,
    limit: usize,
    start: (usize, u16),
    end: (usize, u16),
    pointer: Position,
    rows: BTreeMap<usize, Vec<Cell>>,
    pub dragging: bool,
    pub released: bool,
    pub needs_page: bool,
}
impl TextSelection {
    pub fn new(snapshot: Buffer, area: Rect, start: Position) -> Self {
        Self::new_at(snapshot, area, start, 0, 0)
    }
    pub fn new_at(snapshot: Buffer, area: Rect, start: Position, top: usize, limit: usize) -> Self {
        let point = (top + start.y.saturating_sub(area.y) as usize, start.x);
        let mut selection = Self {
            snapshot,
            area,
            top,
            limit,
            start: point,
            end: point,
            pointer: start,
            rows: BTreeMap::new(),
            dragging: false,
            released: false,
            needs_page: false,
        };
        selection.capture();
        selection
    }
    pub fn capture(&mut self) {
        for y in self.area.y..self.area.bottom() {
            self.rows
                .entry(self.top + (y - self.area.y) as usize)
                .or_insert_with(|| {
                    (self.area.x..self.area.right())
                        .map(|x| self.snapshot[(x, y)].clone())
                        .collect()
                });
        }
        self.needs_page = false;
    }
    pub fn update(&mut self, position: Position) {
        self.pointer = position;
        self.end = (
            self.top
                + position
                    .y
                    .clamp(self.area.y, self.area.bottom().saturating_sub(1))
                    .saturating_sub(self.area.y) as usize,
            position
                .x
                .clamp(self.area.x, self.area.right().saturating_sub(1)),
        );
        self.dragging |= self.end != self.start;
    }
    pub fn edge_direction(&self) -> Option<bool> {
        if !self.dragging || self.released || self.area.height == 0 {
            return None;
        }
        if self.pointer.y <= self.area.y {
            Some(false)
        } else if self.pointer.y >= self.area.bottom().saturating_sub(1) {
            Some(true)
        } else {
            None
        }
    }
    pub fn scroll(&mut self, down: bool, amount: usize) -> bool {
        if self.released {
            return false;
        }
        // Keep adjacent pages overlapping so no selected rows can be skipped.
        let amount = amount.min(self.area.height.max(1) as usize);
        let next = if down {
            self.top.saturating_add(amount).min(self.limit)
        } else {
            self.top.saturating_sub(amount)
        };
        if next == self.top {
            return false;
        }
        self.top = next;
        self.update(self.pointer);
        self.needs_page = true;
        true
    }
    pub fn release(&mut self, position: Position) {
        self.update(position);
        self.released = true;
    }
    fn range(&self, row: usize) -> Option<std::ops::RangeInclusive<u16>> {
        let (start, end) = if self.start <= self.end {
            (self.start, self.end)
        } else {
            (self.end, self.start)
        };
        if row < start.0 || row > end.0 {
            return None;
        }
        Some(
            (if row == start.0 { start.1 } else { self.area.x })..=(if row == end.0 {
                end.1
            } else {
                self.area.right().saturating_sub(1)
            }),
        )
    }
    pub fn text(&self) -> String {
        let mut output = Vec::new();
        for (&y, cells) in &self.rows {
            let Some(range) = self.range(y) else {
                continue;
            };
            let mut row = String::new();
            let mut offset = 0;
            while offset < cells.len() {
                let symbol = cells[offset].symbol();
                let size = UnicodeWidthStr::width(symbol).max(1);
                let x = self.area.x as usize + offset;
                if x <= *range.end() as usize && x + size > *range.start() as usize {
                    row.push_str(symbol);
                }
                offset += size;
            }
            output.push(row.trim_end().to_owned());
        }
        output.join("\n")
    }
    pub fn paint(&self, buffer: &mut Buffer) {
        buffer.clone_from(&self.snapshot);
        for y in self.area.y..self.area.bottom() {
            if let Some(range) = self.range(self.top + (y - self.area.y) as usize) {
                for x in range {
                    let cell = &mut buffer[(x, y)];
                    cell.set_fg(Color::Rgb(0, 0, 0))
                        .set_bg(Color::Rgb(255, 255, 255));
                    cell.modifier
                        .remove(Modifier::REVERSED | Modifier::DIM | Modifier::HIDDEN);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn selection_copies_offscreen_rows_and_can_reverse_direction() {
        let area = Rect::new(2, 1, 12, 2);
        let page = |first: &str, second: &str| {
            let mut buffer = Buffer::empty(Rect::new(0, 0, 30, 5));
            buffer.set_string(2, 1, first, ratatui::style::Style::default());
            buffer.set_string(2, 2, second, ratatui::style::Style::default());
            buffer
        };
        let mut selection = TextSelection::new_at(
            page("first", "second"),
            area,
            Position::new(2, 1),
            0,
            100_000,
        );
        selection.update(Position::new(4, 2));
        assert_eq!(selection.edge_direction(), Some(true));
        assert!(selection.scroll(true, 1));
        selection.snapshot = page("second", "third");
        selection.capture();
        assert_eq!(selection.text(), "first\nsecond\nthi");
        assert!(selection.scroll(true, 1));
        selection.snapshot = page("third", "fourth");
        selection.capture();
        assert_eq!(selection.text(), "first\nsecond\nthird\nfou");
        assert!(selection.scroll(false, 1));
        selection.snapshot = page("second", "third");
        selection.capture();
        selection.release(Position::new(4, 2));
        assert_eq!(selection.text(), "first\nsecond\nthi");
        assert!(!selection.scroll(true, 1));
        assert_eq!(selection.edge_direction(), None);
    }
    #[test]
    fn upward_selection_crosses_large_transcript_offsets() {
        let area = Rect::new(0, 0, 8, 2);
        let mut buffer = Buffer::empty(area);
        buffer.set_string(0, 0, "middle", ratatui::style::Style::default());
        buffer.set_string(0, 1, "last", ratatui::style::Style::default());
        let mut selection =
            TextSelection::new_at(buffer, area, Position::new(3, 1), 70_000, 70_000);
        selection.update(Position::new(0, 0));
        assert_eq!(selection.edge_direction(), Some(false));
        assert!(selection.scroll(false, 1));
        selection.snapshot = Buffer::empty(area);
        selection
            .snapshot
            .set_string(0, 0, "first", ratatui::style::Style::default());
        selection
            .snapshot
            .set_string(0, 1, "middle", ratatui::style::Style::default());
        selection.capture();
        selection.release(Position::new(0, 0));
        assert_eq!(selection.text(), "first\nmiddle\nlast");
    }
    #[test]
    fn reversed_multiline_selection_keeps_unicode_and_excludes_other_panels() {
        let area = Rect::new(2, 1, 12, 2);
        let mut buffer = Buffer::empty(Rect::new(0, 0, 30, 5));
        buffer.set_string(2, 1, "abc界def", ratatui::style::Style::default());
        buffer.set_string(2, 2, "second", ratatui::style::Style::default());
        buffer.set_string(16, 1, "agents", ratatui::style::Style::default());
        let mut selection = TextSelection::new(buffer.clone(), area, Position::new(4, 2));
        selection.update(Position::new(6, 1)); // trailing cell of 界
        assert_eq!(selection.text(), "界def\nsec");
        selection.paint(&mut buffer);
        assert_eq!(buffer[(6, 1)].bg, Color::Rgb(255, 255, 255));
        assert_eq!(buffer[(6, 1)].fg, Color::Rgb(0, 0, 0));
        assert_eq!(buffer[(16, 1)].bg, Color::Reset);
        selection.update(Position::new(0, 0));
        assert_eq!(selection.text(), "abc界def\nsec");
        selection.release(Position::new(0, 0));
        assert!(selection.released && selection.dragging);
        let mut repaint = selection.snapshot.clone();
        selection.paint(&mut repaint);
        assert_eq!(repaint[(6, 1)].bg, Color::Rgb(255, 255, 255));
        assert_eq!(selection.text(), "abc界def\nsec");
    }
}
