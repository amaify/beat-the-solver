# Beat the Solver

A small energy scheduling game. Place 6 hours of factory production into a day of 15-minute power prices without pushing up the site's peak load. Then compare your schedule with the cheapest possible one, or press play to hear your day's rhythm.

![Screenshot](screenshot.png)

## Run it

Open `index.html` in a browser. There is no build step and there are no dependencies.

## Rules

- The batch draws 2 MW and runs as six 1-hour blocks.
- You pay the power price, plus €250 for every MW you add to the site's highest load of the day.
- Prices and loads are made up.

## How the solver works

For each possible peak limit, it uses dynamic programming to find the cheapest way to fit the six blocks, then keeps the best result. The explanation under the chart is filled in from those numbers.

## About

Made for a 30-minute challenge by Tobechukwu John Ugwuanyi, built with Claude. Unofficial, not affiliated with RIZM.
