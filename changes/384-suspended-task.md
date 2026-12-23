- Workspace, Windows: a hard kill of the server just after a named task started no longer leaves a suspended process
  that holds the project folder. The task process is now made inside its Job Object. A program of an MSIX package, which Windows does not make in a job, still starts and
  is put in the job right after.
