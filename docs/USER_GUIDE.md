# BaNCS Studio user guide

## First launch and connection

1. Start BaNCS Studio using the Windows setup instructions and use the browser tab opened by the launcher. Set a default browser and restart the application if the tab does not open.
2. In **Settings**, review the vault path and active mode. Simulation is the initial mode and uses synthetic files, query results and operation outputs.
3. Choose **Check Windows tools** to discover Node.js, OpenSSH and VS Code. Select a server in the header and use **Diagnose** to inspect that server’s available features.
4. Select **Live D1 editing** from the top-bar environment selector and approve local storage of checked-out source. Studio checks the configured D1 source directory and opens the live workspace immediately. Choose a file, **Edit working copy**, then **Save local** or **VS Code**. Switch back by choosing **Simulation**. Custom paths and additional capabilities are under Advanced startup settings and in the vault configuration.

The app reuses Windows OpenSSH aliases and authentication. Enter passwords or handle unknown host keys through your approved SSH process outside BaNCS Studio. The active server and environment remain visible in the workbench.

## Browse, search and compare

1. Open **Code & Diff** and choose **Explorer**. Select a shortcut such as `src`, `pco` or `card`, or enter an authorised remote path.
2. Open a file to inspect its preview. The inspector shows its size, encoding and access. Use the encoding selector when you know the file’s encoding. Use **Download original** for approved binary or text downloads.
3. Open **Search** for filename or content matches in the current directory. Select a result to open the file at the matching line. Use **Ctrl+P** for name search and **Ctrl+Shift+F** for content search.
4. Use **Compare** on a file or **Compare directory** in Explorer to translate the current D1 or D2 path to the other backend region. Directory results cover the listed level. In a managed working copy, compare the local bytes with the checkout baseline separately.

## Check out and edit source

1. On D1 Backend, select a supported text source and create a local working copy. If the file already has a working copy, checkout opens that copy and keeps its edits.
2. Select **VS Code** to launch the native editor with the managed file. You can also edit the working copy in the browser and choose **Save local** or press **Ctrl+S**.
3. Use **Changes** to find modified working copies. Use **Verify remote** for a fresh server check and run a baseline comparison before reviewing a push. Closing an editor tab or switching servers may prompt you to discard unsaved browser edits.
4. For fixed-format source, enter a six-character ASCII developer tag and choose **Preview tag**. Inspect the diff before applying it. Existing identifiers, comment indicators and ambiguous lines are skipped.
5. Select a detected dependency in the inspector to populate the source search. Review the search scope before locating a copybook, program or table definition.

Saves in either editor affect the local working copy. Native editor saves trigger a workspace refresh and a local checkpoint for stable contents. Browser saves retain supported encodings and uniform line endings.

## Review and push

1. Save local edits and select **Review push**. Enter the change description and run the preflight.
2. Review the D1 target path, proposed diff, hashes, encoding and line endings. Confirm only after checking the intended bytes and source warnings.
3. Inspect the returned outcome and open **History** to find the verified push. If your working copy changed after review, create a fresh review.

The simulation can exercise the complete sequence. Live replacement is gated pending a validated remote file-replacement implementation. Approved comparisons use a fresh remote snapshot. A comparison timestamp records when the source was observed.

### Handle conflicts and interrupted pushes

- **Server ahead** means the current server differs from the baseline while the working copy still matches the baseline. Review the server changes before rebasing.
- **Remote conflict** means the working copy and server differ from each other and from the baseline. Review all three versions and accept a reviewed merge or edit the merged text. Rebase records the reviewed server version as the new baseline. Verify it again before preparing another push.
- **Push outcome unknown** means the application could not verify the final result. In **History**, select **Reconcile outcome**. Reconciliation reads the current server bytes and metadata and checks the recorded original and candidate. If it cannot establish either outcome, retain the record for manual inspection.

## Manage change sets and revisions

Open **History** to create, archive or reopen a change set. Select a checked-out file in the history selector and associate it with the current change set. Multiple associations can refer to the same working copy. **Review change-set push** prepares the modified files in association order. During confirmation the queue stops after the first failure.

Select a file to see its local checkpoints. Choose **Restore locally** to recover a selected version. Check the current working copy and approve the restore before replacing it. Verified push history records an exact backup and uploaded snapshot. Remote rollback requires a separate review against the current server and uses the same safeguards as a source push.

## Compile COBOL

Open a D1 COBOL source and select **Review remote compile**. Check the remote path, working directory and source revision in the review, then confirm. Read the compiler output and diagnostics in the operation console. **Push and compile** opens the compilation review after the push is verified and ties it to the uploaded revision.

Live compilation requires an approved handler and the compiler capability. In live mode, interpret the handler’s results using your site’s compiler conventions.

## Run SQL and browse DDL

1. Select an approved backend and open **SQL Studio**. Enter one read-only statement and choose **Run statement** or press **Ctrl+Enter**. A synthetic query to try is `SELECT ACCOUNT_ID, STATUS, BALANCE FROM DEMO.ACCOUNTS`.
2. Inspect the result grid, SQLSTATE and truncation indicators. Use **Raw output** for the original CLP response. Export rows only when local storage of that data is authorised.
3. Select **Build schema index** in the schema sidebar and filter the discovered files. Open a DDL file to see its raw text and optionally insert a SELECT template.
4. Name and save a favourite only when local storage of its SQL text is approved. With the proper D1 capability, use **Review script** to preview a script and its target before execution.

Live read queries require a verified database-side read-only boundary. Persistent DB2 sessions are gated pending site validation.

## Run CAT jobs and inspect output

1. Open **Batch & Ops** with D1 Backend selected. Load the configured CAT job directory, filter the list and choose a job.
2. Select **Review job**. Check the exact job path, its revision and working directory before you confirm.
3. Watch the execution console for output and status. Candidate spool or sysout files can also be inspected under **Logs & Spool**. Check their timestamps and identifiers before associating them with a job on a shared server.
4. In **Logs & Spool**, select a configured output directory, select a file and choose the first or last 500 lines. Filter the loaded preview or refresh it to read current contents.

## Authorised server operations

Use **Check status** for a configured frontend health check. **Review startup** requires the corresponding frontend capability and approved handler. Review the server name and working directory, confirm, then check application health separately.

For a D1 backend restart, enter the operational reason and choose **Review restart**. Confirm the target and type its displayed phrase. Use this only for an authorised restart and verify the service afterwards. If a connection drops during an execution, inspect the operation record and the server’s state before submitting another request.
