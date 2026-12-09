import { ColumnAndRow } from "./ColumnAndRow";

/**
 * Precomputes the offsets at which each line starts, so that turning a character
 * index into a line and column is O(log lines) instead of scanning the whole input.
 */
export class PositionTracker {
  private readonly lineStarts: number[] = [0];

  public constructor(source: string) {
    for (let i = 0; i < source.length; i++) {
      // unicode character 10 is \n
      if (source.charCodeAt(i) === 10) this.lineStarts.push(i + 1);
    }
  }

  public calculate(index: number): ColumnAndRow {
    const lineStarts = this.lineStarts;
    let low = 0;
    let high = lineStarts.length - 1;

    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (lineStarts[mid] <= index) low = mid;
      else high = mid - 1;
    }

    return new ColumnAndRow(low, index - lineStarts[low]);
  }
}
