- A program that awaits a promise after it rejected gets the error at its `await`, and no longer loses the whole run. A
  promise that is still rejected and unhandled when the program ends is the error of the run.
- `console.log` shows the name and message of an `Error`, `undefined`, and the entries of a `Map` and a `Set`.
- The line numbers of a program error are those of the program, a syntax error shows no frame of the runner, and a
  thrown object shows its content.
- A tool result that is a bare number stays text when it is clearly no float: a version such as `1.10`, a short hash
  such as `1e3`, or a number that is not finite, such as `12e4567`. `42`, `2.0` and `1e-05` are still numbers.
- `hints approve --replace` takes the nested bullets of a hint with it, and they have no number of their own.
