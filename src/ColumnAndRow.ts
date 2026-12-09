export class ColumnAndRow {
  public readonly column: number;
  public readonly row: number;

  public constructor(row: number, column: number) {
    this.column = column;
    this.row = row;
  }

  public getActualRow() {
    return this.row + 1;
  }

  public getActualColumn() {
    return this.column;
  }
}
