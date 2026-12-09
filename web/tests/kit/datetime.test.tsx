import { act, fireEvent, render, screen } from '@testing-library/preact';
import { useState } from 'preact/hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DateField, MonthGrid, type PlainDate, type PlainTime, TimeField } from '@kit/datetime';
import { toISODate } from '@lib/time';

const today: PlainDate = { year: 2026, month: 12, day: 9 };

describe('MonthGrid', () => {
  function Harness({ onSelect }: { onSelect: (date: PlainDate) => void }) {
    const [month, setMonth] = useState({ year: 2026, month: 12 });
    return (
      <MonthGrid
        month={month}
        onMonthChange={setMonth}
        value={today}
        today={today}
        onSelect={onSelect}
        locale="en-GB"
        weekStart={1}
        max={{ year: 2027, month: 1, day: 10 }}
      />
    );
  }

  it('moves by day, week and month, and stops at the limit', () => {
    const onSelect = vi.fn();
    render(<Harness onSelect={onSelect} />);
    const day = screen.getByRole('button', { name: 'Wednesday, 9 December 2026' });
    day.focus();
    fireEvent.keyDown(day, { key: 'ArrowDown' });
    expect(document.activeElement?.getAttribute('data-date')).toBe('2026-12-16');
    fireEvent.keyDown(document.activeElement!, { key: 'PageDown' });
    expect(document.activeElement?.getAttribute('data-date')).toBe('2027-01-10');
    expect(screen.getByRole('heading').textContent).toBe('January 2027');
    fireEvent.keyDown(document.activeElement!, { key: 'Enter' });
    expect(onSelect).toHaveBeenCalledWith({ year: 2027, month: 1, day: 10 });
    expect(screen.getByRole('button', { name: 'Monday, 11 January 2027' }).getAttribute('aria-disabled')).toBe('true');
  });
});

describe('DateField', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 9, 12, 0));
  });
  afterEach(() => vi.useRealTimers());

  function Harness({ onValue }: { onValue: (date: PlainDate | null) => void }) {
    const [value, setValue] = useState<PlainDate | null>(null);
    return (
      <DateField
        label="Due"
        value={value}
        onValue={(date) => {
          setValue(date);
          onValue(date);
        }}
      />
    );
  }

  it('reads typed words and shows a preview first', () => {
    const onValue = vi.fn();
    render(<Harness onValue={onValue} />);
    const input = screen.getByLabelText('Due');
    fireEvent.input(input, { target: { value: 'tomorrow' } });
    expect(screen.getByText(/^→ /)).toBeTruthy();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onValue).toHaveBeenCalledWith({ year: 2026, month: 12, day: 10 });
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(toISODate(onValue.mock.lastCall?.[0] as PlainDate)).toBe('2026-12-11');
  });

  it('says when the text is not a date and keeps the old value', () => {
    const onValue = vi.fn();
    render(<Harness onValue={onValue} />);
    const input = screen.getByLabelText('Due');
    fireEvent.input(input, { target: { value: 'someday' } });
    expect(screen.getByRole('alert').textContent).toContain("doesn't look like a date");
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(onValue).not.toHaveBeenCalled();
  });
});

describe('TimeField', () => {
  it('reads "3pm" and lists durations from a start time', () => {
    const onValue = vi.fn<(time: PlainTime | null) => void>();
    render(<TimeField label="Ends" value={null} onValue={onValue} durationFrom={{ hour: 9, minute: 0 }} />);
    const input = screen.getByRole('combobox', { name: 'Ends' });
    act(() => input.focus());
    const first = screen.getAllByRole('option')[0];
    expect(first?.textContent).toMatch(/\(30 min\)$/);
    fireEvent.input(input, { target: { value: '3pm' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onValue).toHaveBeenCalledWith({ hour: 15, minute: 0 });
  });
});
