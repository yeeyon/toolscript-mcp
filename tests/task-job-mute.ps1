# A fake Windows helper that reports `ready`, takes the frame of a task and then says nothing (issue #384): a background
# task must still end. It ends when the host closes its standard input.
param([string]$Pipe)
$client = [System.IO.Pipes.NamedPipeClientStream]::new('.', $Pipe, [System.IO.Pipes.PipeDirection]::Out)
$client.Connect(5000)
$writer = [System.IO.StreamWriter]::new($client)
$writer.AutoFlush = $true
$writer.Write("ready`n")
$stdin = [Console]::OpenStandardInput()
$buffer = [byte[]]::new(4096)
while ($stdin.Read($buffer, 0, $buffer.Length) -gt 0) {}
