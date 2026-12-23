/**
 * VS Code Extension – Keep this header in every file.
 *
 * ✱ Comments in English only.
 * ✱ Each section must have a name + brief description.
 * ✱ Keep it simple – follow the KISS principle.
 */
'use strict';


// === Catalog ================================================================
// One row per SQL Server Agent function of the inventory, grouped by object. A
// report runs a read-only SELECT / procedure and shows its rows in this tab; a
// script only writes T-SQL to a new query tab - nothing is run from here.

const AGENT_GROUPS = [
    {
        id: 'service',
        label: 'Service Agent',
        actions: [
            { id: 'SVC1', label: 'Agent status and properties', kind: 'report', priority: 'P1', description: 'Service state, Agent properties and the Agent XPs / Database Mail XPs options.' },
            { id: 'SVC2', label: 'Change Agent properties', kind: 'script', priority: 'P2', description: 'sp_set_sqlagent_properties with only the properties filled in.', params: [
                { name: 'autoStart', label: 'Start Agent automatically' },
                { name: 'sqlserverRestart', label: 'Restart Agent when SQL Server restarts' },
                { name: 'jobhistoryMaxRows', label: 'Job history rows (max)', placeholder: '1000' },
                { name: 'jobhistoryMaxRowsPerJob', label: 'Job history rows per job (max)', placeholder: '100' },
                { name: 'errorloggingLevel', label: 'Error logging level (1-4)', placeholder: '3' },
                { name: 'errorlogFile', label: 'Error log file', placeholder: 'SQLAGENT.OUT' },
                { name: 'monitorAutostart', label: 'Start the monitor automatically' },
                { name: 'jobShutdownTimeout', label: 'Job shutdown timeout (s)', placeholder: '15' },
                { name: 'useDatabasemail', label: 'Use Database Mail' },
                { name: 'databasemailProfile', label: 'Database Mail profile', placeholder: 'SQLAgentMailProfile' },
                { name: 'emailProfile', label: 'E-mail profile', placeholder: 'SQLAgentMailProfile' },
                { name: 'sysadminOnly', label: 'Limit the Agent to sysadmin' }
            ] },
            { id: 'SVC3', label: 'Enable or disable Agent XPs', kind: 'script', priority: 'P2', description: 'sp_configure Agent XPs and RECONFIGURE; normally driven by the service state.', params: [
                { name: 'enabled', label: 'Agent XPs enabled', required: true }
            ] },
            { id: 'SVC4', label: 'Start, stop or restart the Agent service', kind: 'script', priority: 'P3', description: 'xp_servicecontrol on the Agent service; SSMS and the Configuration Manager remain the normal way.', params: [
                { name: 'action', label: 'Action', required: true },
                { name: 'serviceName', label: 'Service name', value: 'SQLSERVERAGENT', required: true, placeholder: 'SQLSERVERAGENT or SQLAGENT$INSTANCE' }
            ] }
        ]
    },
    {
        id: 'jobs',
        label: 'Jobs',
        actions: [
            { id: 'JOB1', label: 'Jobs', kind: 'report', priority: 'P1', description: 'The overview of the jobs: state, last run and outcome, next run and failures of the last 24 hours, the jobs to look at first. Click a job for its history, steps and schedules.', params: [
                { name: 'top', label: 'Rows', placeholder: '100' }
            ] },
            { id: 'JOB2', label: 'Job details', kind: 'report', priority: 'P1', description: 'General properties, targets and linked alerts of a job.', params: [
                { name: 'jobName', label: 'Job', required: true }
            ] },
            { id: 'JOB3', label: 'Job steps', kind: 'report', priority: 'P1', description: 'Order, name, subsystem, database, command, actions, retries, output file and proxy of each step.', params: [
                { name: 'jobName', label: 'Job', required: true }
            ] },
            { id: 'JOB4', label: 'Job history', kind: 'report', priority: 'P1', description: 'Last runs of a job: date, time, duration, step, result and message, with period and status filters.', params: [
                { name: 'jobName', label: 'Job', required: true },
                { name: 'status', label: 'Status' },
                { name: 'top', label: 'Rows', placeholder: '100' },
                { name: 'hours', label: 'Last hours (0 = all)', placeholder: '0' }
            ] },
            { id: 'JOB5', label: 'Job schedules', kind: 'report', priority: 'P1', description: 'Schedules attached to a job: name, enabled, frequency, active window, last and next run.', params: [
                { name: 'jobName', label: 'Job', required: true }
            ] },
            { id: 'JOB6', label: 'Script CREATE for an existing job', kind: 'script', priority: 'P1', description: 'sp_add_job, sp_add_jobstep for each step, the schedules and sp_add_jobserver, under a target job name.', params: [
                { name: 'jobName', label: 'Source job', required: true },
                { name: 'newJobName', label: 'New job name', required: true, placeholder: 'copy_of_job' }
            ] },
            { id: 'JOB7', label: 'Script CREATE for a new job', kind: 'script', priority: 'P1', description: 'sp_add_job, its first step and sp_add_jobserver (this server); a commented placeholder shows where a schedule goes.', params: [
                { name: 'newJobName', label: 'Job name', required: true, placeholder: 'Nightly load' },
                { name: 'enabled', label: 'Enabled', required: true },
                { name: 'description', label: 'Description', placeholder: '(optional)' },
                { name: 'ownerLoginName', label: 'Owner' },
                { name: 'categoryName', label: 'Category' },
                { name: 'stepName', label: 'First step name', value: 'Step 1', required: true },
                { name: 'subsystem', label: 'Subsystem', required: true },
                { name: 'databaseName', label: 'Database' },
                { name: 'command', label: 'Command', required: true, placeholder: 'SELECT 1;' },
                { name: 'onSuccessAction', label: 'On success', required: true },
                { name: 'onSuccessStepId', label: 'On success, go to step' },
                { name: 'onFailAction', label: 'On failure', required: true },
                { name: 'onFailStepId', label: 'On failure, go to step' },
                { name: 'retryAttempts', label: 'Retry attempts', placeholder: '0' },
                { name: 'retryInterval', label: 'Retry interval (min)', placeholder: '1' },
                { name: 'outputFile', label: 'Output file', placeholder: 'C:\\Logs\\job_output.txt' },
                { name: 'proxyName', label: 'Proxy' }
            ] },
            { id: 'JOB8', label: 'Change job properties', kind: 'script', priority: 'P2', description: 'sp_update_job for the fields filled in: name, description, category, owner, enabled.', params: [
                { name: 'jobName', label: 'Job', required: true },
                { name: 'newName', label: 'New name', placeholder: '(unchanged)' },
                { name: 'description', label: 'Description', placeholder: '(unchanged)' },
                { name: 'categoryName', label: 'Category' },
                { name: 'ownerLoginName', label: 'Owner' },
                { name: 'enabled', label: 'Enabled' }
            ] },
            { id: 'JOB9', label: 'Enable or disable a job', kind: 'script', priority: 'P2', description: 'sp_update_job @enabled = 1 or 0.', params: [
                { name: 'jobName', label: 'Job', required: true },
                { name: 'enabled', label: 'Enabled', required: true }
            ] },
            { id: 'JOB10', label: 'Start a job', kind: 'script', priority: 'P1', description: 'sp_start_job, from the first step or from a chosen step.', params: [
                { name: 'jobName', label: 'Job', required: true },
                { name: 'stepName', label: 'Start at step' }
            ] },
            { id: 'JOB11', label: 'Stop a job', kind: 'script', priority: 'P2', description: 'sp_stop_job for a job currently running.', params: [
                { name: 'jobName', label: 'Job', required: true }
            ] },
            { id: 'JOB12', label: 'Delete a job', kind: 'script', priority: 'P2', description: 'sp_delete_job, with the history and unused schedules removed when chosen.', params: [
                { name: 'jobName', label: 'Job', required: true },
                { name: 'deleteHistory', label: 'Delete its history' },
                { name: 'deleteUnusedSchedule', label: 'Delete unused schedules' }
            ] },
            { id: 'JOB13', label: 'Add a job step', kind: 'script', priority: 'P2', description: 'sp_add_jobstep: name, subsystem, database, command, actions, retries, output file and proxy.', params: [
                { name: 'jobName', label: 'Job', required: true },
                { name: 'stepName', label: 'Step name', required: true, placeholder: 'Load data' },
                { name: 'subsystem', label: 'Subsystem', required: true },
                { name: 'databaseName', label: 'Database' },
                { name: 'command', label: 'Command', required: true, placeholder: 'SELECT 1;' },
                { name: 'onSuccessAction', label: 'On success', required: true },
                { name: 'onSuccessStepId', label: 'On success, go to step' },
                { name: 'onFailAction', label: 'On failure', required: true },
                { name: 'onFailStepId', label: 'On failure, go to step' },
                { name: 'retryAttempts', label: 'Retry attempts', placeholder: '0' },
                { name: 'retryInterval', label: 'Retry interval (min)', placeholder: '1' },
                { name: 'outputFile', label: 'Output file', placeholder: 'C:\\Logs\\step_output.txt' },
                { name: 'proxyName', label: 'Proxy' }
            ] },
            { id: 'JOB14', label: 'Change a job step', kind: 'script', priority: 'P2', description: 'sp_update_jobstep: the same properties as adding a step, for the step id chosen.', params: [
                { name: 'jobName', label: 'Job', required: true },
                { name: 'stepId', label: 'Step', required: true },
                { name: 'stepName', label: 'New step name', placeholder: '(unchanged)' },
                { name: 'subsystem', label: 'Subsystem', required: true },
                { name: 'databaseName', label: 'Database' },
                { name: 'command', label: 'Command', required: true },
                { name: 'onSuccessAction', label: 'On success', required: true },
                { name: 'onSuccessStepId', label: 'On success, go to step' },
                { name: 'onFailAction', label: 'On failure', required: true },
                { name: 'onFailStepId', label: 'On failure, go to step' },
                { name: 'retryAttempts', label: 'Retry attempts', placeholder: '0' },
                { name: 'retryInterval', label: 'Retry interval (min)', placeholder: '1' },
                { name: 'outputFile', label: 'Output file', placeholder: '(unchanged)' },
                { name: 'proxyName', label: 'Proxy' }
            ] },
            { id: 'JOB15', label: 'Delete a job step', kind: 'script', priority: 'P2', description: 'sp_delete_jobstep for one step of a job.', params: [
                { name: 'jobName', label: 'Job', required: true },
                { name: 'stepId', label: 'Step', required: true }
            ] },
            { id: 'JOB16', label: 'Change job notifications', kind: 'script', priority: 'P2', description: 'sp_update_job: event log, e-mail, pager and net send levels, operators and delete level.', params: [
                { name: 'jobName', label: 'Job', required: true },
                { name: 'notifyLevelEventlog', label: 'Event log level', required: true },
                { name: 'notifyLevelEmail', label: 'E-mail level', required: true },
                { name: 'notifyEmailOperatorName', label: 'E-mail operator' },
                { name: 'notifyLevelPage', label: 'Pager level', required: true },
                { name: 'notifyPageOperatorName', label: 'Pager operator' },
                { name: 'notifyLevelNetsend', label: 'Net send level', required: true },
                { name: 'notifyNetsendOperatorName', label: 'Net send operator' },
                { name: 'deleteLevel', label: 'Delete job when' }
            ] },
            { id: 'JOB17', label: 'Step output log', kind: 'report', priority: 'P2', description: 'Rows of sysjobstepslogs for a step or every step of a job: dates, size and truncated text.', params: [
                { name: 'jobName', label: 'Job', required: true },
                { name: 'stepId', label: 'Step' }
            ] },
            { id: 'JOB18', label: 'Attach a shared schedule', kind: 'script', priority: 'P2', description: 'sp_attach_schedule: attaches an existing schedule to a job.', params: [
                { name: 'jobName', label: 'Job', required: true },
                { name: 'scheduleName', label: 'Schedule', required: true }
            ] },
            { id: 'JOB19', label: 'Detach a schedule', kind: 'script', priority: 'P2', description: 'sp_detach_schedule: removes a schedule from a job without deleting it.', params: [
                { name: 'jobName', label: 'Job', required: true },
                { name: 'scheduleName', label: 'Schedule', required: true }
            ] },
            { id: 'JOB20', label: 'Purge job history', kind: 'script', priority: 'P3', description: 'sp_purge_jobhistory for one job, from a date or for all its history.', params: [
                { name: 'jobName', label: 'Job', required: true },
                { name: 'oldestDate', label: 'From (blank = all)', placeholder: 'yyyy-mm-dd hh:mm:ss' }
            ] },
            { id: 'JOB21', label: 'Change job targets', kind: 'script', priority: 'P3', description: 'sp_add_jobserver / sp_delete_jobserver, or sp_apply_job_to_targets / sp_remove_job_from_targets for groups and servers.', params: [
                { name: 'operation', label: 'Operation', required: true },
                { name: 'jobName', label: 'Job', required: true },
                { name: 'serverName', label: 'Target server (blank = (local))', placeholder: '(local)' },
                { name: 'targetGroup', label: 'Target group' },
                { name: 'targetServers', label: 'Target servers (comma separated)', placeholder: 'SRV1, SRV2' }
            ] },
            { id: 'JOB22', label: 'Edit a whole job', kind: 'script', editor: true, priority: 'P1', description: 'A new job or an existing one on one screen: its properties, its steps in their order, its schedules. The script only holds what you changed.', params: [
                { name: 'jobName', label: 'Job' }
            ] }
        ]
    },
    {
        id: 'activity',
        label: 'Job Activity Monitor',
        actions: [
            { id: 'JAM1', label: 'Job Activity Monitor', kind: 'report', priority: 'P1', description: 'Current execution state, current step, retry, last run and next run of every job; Refresh and Auto refresh read it again.' },
            { id: 'JAM2', label: 'Agent session activity', kind: 'report', priority: 'P2', description: 'Agent sessions and the jobs active or orphaned in each session.' },
            { id: 'JAM3', label: 'Timeline of the jobs', kind: 'report', priority: 'P1', description: 'What ran, what runs and what runs next on one time axis: one line per job, a bar per run with its outcome.', params: [
                { name: 'hours', label: 'Period' }
            ] }
        ]
    },
    {
        id: 'operators',
        label: 'Operators',
        actions: [
            { id: 'OP1', label: 'Operators', kind: 'report', priority: 'P2', description: 'Name, enabled, e-mail, pager and schedule, net send, category and website of every operator.' },
            { id: 'OP2', label: 'Operator notifications', kind: 'report', priority: 'P3', description: 'Alerts linked to an operator and the notification method of each.', params: [
                { name: 'operatorName', label: 'Operator', required: true }
            ] },
            { id: 'OP3', label: 'Create an operator', kind: 'script', priority: 'P2', description: 'sp_add_operator: name, enabled, e-mail, pager and schedule, net send, category.', params: [
                { name: 'operatorName', label: 'Operator name', required: true, placeholder: 'DBA on call' },
                { name: 'enabled', label: 'Enabled', required: true },
                { name: 'emailAddress', label: 'E-mail address', placeholder: 'dba@example.com' },
                { name: 'pagerAddress', label: 'Pager address', placeholder: 'pager@example.com' },
                { name: 'pagerDays', label: 'Pager days' },
                { name: 'pagerStart', label: 'Pager start time', placeholder: 'yyyy-mm-dd hh:mm:ss' },
                { name: 'pagerEnd', label: 'Pager end time', placeholder: 'yyyy-mm-dd hh:mm:ss' },
                { name: 'netsendAddress', label: 'Net send address', placeholder: 'HOSTNAME' },
                { name: 'categoryName', label: 'Category' }
            ] },
            { id: 'OP4', label: 'Change an operator', kind: 'script', priority: 'P2', description: 'sp_update_operator: only the fields filled in are changed.', params: [
                { name: 'operatorName', label: 'Operator', required: true },
                { name: 'newName', label: 'New name', placeholder: '(unchanged)' },
                { name: 'enabled', label: 'Enabled' },
                { name: 'emailAddress', label: 'E-mail address', placeholder: '(unchanged)' },
                { name: 'pagerAddress', label: 'Pager address', placeholder: '(unchanged)' },
                { name: 'pagerDays', label: 'Pager days' },
                { name: 'pagerStart', label: 'Pager start time', placeholder: 'yyyy-mm-dd hh:mm:ss' },
                { name: 'pagerEnd', label: 'Pager end time', placeholder: 'yyyy-mm-dd hh:mm:ss' },
                { name: 'netsendAddress', label: 'Net send address', placeholder: '(unchanged)' },
                { name: 'categoryName', label: 'Category' }
            ] },
            { id: 'OP5', label: 'Delete an operator', kind: 'script', priority: 'P3', description: 'sp_delete_operator, with its alerts reassigned to another operator when chosen.', params: [
                { name: 'operatorName', label: 'Operator', required: true },
                { name: 'reassignTo', label: 'Reassign its notifications to' }
            ] },
            { id: 'OP6', label: 'Send a test notification to an operator', kind: 'script', priority: 'P3', description: 'sp_notify_operator; needs Database Mail configured and Database Mail XPs = 1.', params: [
                { name: 'operatorName', label: 'Operator', required: true },
                { name: 'subject', label: 'Subject', value: 'Test notification', required: true },
                { name: 'body', label: 'Body', value: 'Test message from SQL Server Agent.', required: true },
                { name: 'profileName', label: 'Database Mail profile', placeholder: '(default profile)' },
                { name: 'fileAttachments', label: 'File attachments', placeholder: 'C:\\Logs\\file.txt' }
            ] }
        ]
    },
    {
        id: 'alerts',
        label: 'Alerts',
        actions: [
            { id: 'AL1', label: 'Alerts', kind: 'report', priority: 'P2', description: 'Name, type, severity or message id, enabled, category, response job, last occurrence and response.' },
            { id: 'AL2', label: 'Alert details', kind: 'report', priority: 'P3', description: 'Properties, response job, SNMP, options and the operators notified with their methods.', params: [
                { name: 'alertName', label: 'Alert', required: true }
            ] },
            { id: 'AL3', label: 'Create an alert', kind: 'script', priority: 'P2', description: 'sp_add_alert for a SQL Server event, a performance condition or a WMI event, with its options and optional notification.', params: [
                { name: 'alertName', label: 'Alert name', required: true, placeholder: 'Deadlock detected' },
                { name: 'alertType', label: 'Alert type', required: true },
                { name: 'severity', label: 'Severity (1-25)' },
                { name: 'messageId', label: 'Message id' },
                { name: 'performanceCondition', label: 'Performance condition', placeholder: 'SQLServer:SQL Statistics\\Batch Requests/sec > 1000' },
                { name: 'wmiNamespace', label: 'WMI namespace', placeholder: '\\\\SERVER\\root\\Microsoft\\SqlServer\\ServerEvents\\MSSQLSERVER' },
                { name: 'wmiQuery', label: 'WMI query', placeholder: 'SELECT * FROM DDL_EVENT_SP_DATABASE' },
                { name: 'enabled', label: 'Enabled', required: true },
                { name: 'delayBetweenResponses', label: 'Delay between responses (s)', placeholder: '60' },
                { name: 'includeEventDescriptionIn', label: 'Include event description in' },
                { name: 'notificationMessage', label: 'Notification message', placeholder: '(optional)' },
                { name: 'databaseName', label: 'Database' },
                { name: 'eventDescriptionKeyword', label: 'Event description keyword', placeholder: '(optional)' },
                { name: 'jobName', label: 'Response job' },
                { name: 'raiseSnmpTrap', label: 'Raise SNMP trap' },
                { name: 'categoryName', label: 'Category' },
                { name: 'operatorName', label: 'Notify operator' },
                { name: 'notificationMethod', label: 'Notification method' }
            ] },
            { id: 'AL4', label: 'Enable or disable an alert', kind: 'script', priority: 'P2', description: 'sp_update_alert @enabled = 1 or 0.', params: [
                { name: 'alertName', label: 'Alert', required: true },
                { name: 'enabled', label: 'Enabled', required: true }
            ] },
            { id: 'AL5', label: 'Change an alert', kind: 'script', priority: 'P3', description: 'sp_update_alert: only the fields filled in are changed, with the same options as creating an alert.', params: [
                { name: 'alertName', label: 'Alert', required: true },
                { name: 'newName', label: 'New name', placeholder: '(unchanged)' },
                { name: 'alertType', label: 'Alert type', required: true },
                { name: 'severity', label: 'Severity (1-25)' },
                { name: 'messageId', label: 'Message id' },
                { name: 'performanceCondition', label: 'Performance condition', placeholder: '(unchanged)' },
                { name: 'wmiNamespace', label: 'WMI namespace', placeholder: '(unchanged)' },
                { name: 'wmiQuery', label: 'WMI query', placeholder: '(unchanged)' },
                { name: 'enabled', label: 'Enabled' },
                { name: 'delayBetweenResponses', label: 'Delay between responses (s)', placeholder: '(unchanged)' },
                { name: 'includeEventDescriptionIn', label: 'Include event description in' },
                { name: 'notificationMessage', label: 'Notification message', placeholder: '(unchanged)' },
                { name: 'databaseName', label: 'Database' },
                { name: 'eventDescriptionKeyword', label: 'Event description keyword', placeholder: '(unchanged)' },
                { name: 'jobName', label: 'Response job' },
                { name: 'raiseSnmpTrap', label: 'Raise SNMP trap' },
                { name: 'categoryName', label: 'Category' }
            ] },
            { id: 'AL6', label: 'Delete an alert', kind: 'script', priority: 'P3', description: 'sp_delete_alert for one alert.', params: [
                { name: 'alertName', label: 'Alert', required: true }
            ] },
            { id: 'AL7', label: 'Add an alert notification', kind: 'script', priority: 'P2', description: 'sp_add_notification: grant an operator the e-mail, pager or net-send notification of an alert.', params: [
                { name: 'alertName', label: 'Alert', required: true },
                { name: 'operatorName', label: 'Operator', required: true },
                { name: 'method', label: 'Notification method', required: true }
            ] },
            { id: 'AL8', label: 'Remove an alert notification', kind: 'script', priority: 'P3', description: 'sp_delete_notification: removes an operator from the notifications of an alert.', params: [
                { name: 'alertName', label: 'Alert', required: true },
                { name: 'operatorName', label: 'Operator', required: true }
            ] }
        ]
    },
    {
        id: 'proxies',
        label: 'Proxies & Credentials',
        actions: [
            { id: 'PRX1', label: 'Proxies and principals', kind: 'report', priority: 'P2', description: 'Proxies with their credential, the logins and roles allowed and the subsystems allowed.' },
            { id: 'PRX2', label: 'Credentials', kind: 'report', priority: 'P2', description: 'Credential name, identity, target and dates; the secret is never shown.' },
            { id: 'PRX3', label: 'Create a proxy', kind: 'script', priority: 'P2', description: 'sp_add_proxy with its credential; commented calls show how to authorize a principal and a subsystem.', params: [
                { name: 'proxyName', label: 'Proxy name', required: true, placeholder: 'PowerShell proxy' },
                { name: 'enabled', label: 'Enabled', required: true },
                { name: 'description', label: 'Description', placeholder: '(optional)' },
                { name: 'credentialName', label: 'Credential' }
            ] },
            { id: 'PRX4', label: 'Change a proxy', kind: 'script', priority: 'P2', description: 'sp_update_proxy: only the fields filled in are changed.', params: [
                { name: 'proxyName', label: 'Proxy', required: true },
                { name: 'newName', label: 'New name', placeholder: '(unchanged)' },
                { name: 'enabled', label: 'Enabled' },
                { name: 'description', label: 'Description', placeholder: '(unchanged)' },
                { name: 'credentialName', label: 'Credential' }
            ] },
            { id: 'PRX5', label: 'Delete a proxy', kind: 'script', priority: 'P3', description: 'sp_delete_proxy for one proxy.', params: [
                { name: 'proxyName', label: 'Proxy', required: true }
            ] },
            { id: 'PRX6', label: 'Grant or revoke a principal on a proxy', kind: 'script', priority: 'P2', description: 'sp_grant_login_to_proxy or sp_revoke_login_from_proxy for a login, a fixed server role or an msdb role.', params: [
                { name: 'proxyName', label: 'Proxy', required: true },
                { name: 'action', label: 'Action', required: true },
                { name: 'principalType', label: 'Principal type', required: true },
                { name: 'loginName', label: 'Login' },
                { name: 'fixedServerRole', label: 'Fixed server role' },
                { name: 'msdbRole', label: 'msdb role' }
            ] },
            { id: 'PRX7', label: 'Grant or revoke a subsystem on a proxy', kind: 'script', priority: 'P2', description: 'sp_grant_proxy_to_subsystem or sp_revoke_proxy_from_subsystem for one subsystem.', params: [
                { name: 'proxyName', label: 'Proxy', required: true },
                { name: 'action', label: 'Action', required: true },
                { name: 'subsystem', label: 'Subsystem', required: true }
            ] },
            { id: 'CRD1', label: 'Create a credential', kind: 'script', priority: 'P2', description: 'CREATE CREDENTIAL with the secret left as N\'<REPLACE_WITH_SECRET>\': the tool never asks for or stores the secret.', params: [
                { name: 'credentialName', label: 'Credential name', required: true, placeholder: 'AgentProxyCredential' },
                { name: 'credentialIdentity', label: 'Identity', required: true, placeholder: 'DOMAIN\\account' }
            ] },
            { id: 'CRD2', label: 'Change a credential', kind: 'script', priority: 'P3', description: 'ALTER CREDENTIAL with the secret left as N\'<REPLACE_WITH_SECRET>\'.', params: [
                { name: 'credentialName', label: 'Credential', required: true },
                { name: 'credentialIdentity', label: 'Identity', required: true, placeholder: 'DOMAIN\\account' }
            ] },
            { id: 'CRD3', label: 'Delete a credential', kind: 'script', priority: 'P3', description: 'DROP CREDENTIAL; fails while a proxy still uses it.', params: [
                { name: 'credentialName', label: 'Credential', required: true }
            ] }
        ]
    },
    {
        id: 'errorlog',
        label: 'Error Logs',
        actions: [
            { id: 'LOG1', label: 'Agent error log files', kind: 'report', priority: 'P2', description: 'Files SQLAGENT.* of the Agent log folder with size and last write time.' },
            { id: 'LOG2', label: 'Agent error log', kind: 'report', priority: 'P1', description: 'Reads the Agent error log (sp_readerrorlog provider 2): last hours, archive number and text search.', params: [
                { name: 'log', label: 'Log number (0 = current)', placeholder: '0' },
                { name: 'hours', label: 'Last hours (0 = all)', placeholder: '24' },
                { name: 'search', label: 'Containing', placeholder: '(any text)' }
            ] },
            { id: 'LOG3', label: 'Recycle the Agent error log', kind: 'script', priority: 'P3', description: 'sp_cycle_agent_errorlog closes SQLAGENT.OUT and starts a new one.' }
        ]
    },
    {
        id: 'categories',
        label: 'Job Categories',
        actions: [
            { id: 'CAT1', label: 'Categories', kind: 'report', priority: 'P3', description: 'Job, alert and operator categories with the number of objects attached.' },
            { id: 'CAT2', label: 'Add, rename or delete a category', kind: 'script', priority: 'P3', description: 'sp_add_category, sp_update_category or sp_delete_category for a job, alert or operator category.', params: [
                { name: 'action', label: 'Action', required: true },
                { name: 'categoryClass', label: 'Class', required: true },
                { name: 'categoryType', label: 'Type' },
                { name: 'categoryName', label: 'Category' },
                { name: 'newName', label: 'Name' }
            ] }
        ]
    },
    {
        id: 'schedules',
        label: 'Shared Schedules',
        actions: [
            { id: 'SCH1', label: 'Shared schedules', kind: 'report', priority: 'P2', description: 'Name, enabled, frequency, active window, owner and the jobs using each schedule.' },
            { id: 'SCH2', label: 'Create a schedule', kind: 'script', priority: 'P2', description: 'sp_add_schedule with its frequency and window, attached to a job when one is chosen.', params: [
                { name: 'scheduleName', label: 'Schedule name', required: true, placeholder: 'Nightly 02:00' },
                { name: 'jobName', label: 'Attach to job' },
                { name: 'enabled', label: 'Enabled', required: true },
                { name: 'freqType', label: 'Runs', required: true },
                { name: 'freqRelativeInterval', label: 'Which one' },
                { name: 'freqInterval', label: 'Every (days)' },
                { name: 'freqRecurrenceFactor', label: 'Every (weeks)' },
                { name: 'freqSubdayType', label: 'In the day', required: true },
                { name: 'freqSubdayInterval', label: 'Repeat every' },
                { name: 'dayEnd', label: 'Until, each day', placeholder: '23:59:59' },
                { name: 'activeStart', label: 'First day, and time in the day', required: true, placeholder: 'yyyy-mm-dd hh:mm:ss' },
                { name: 'activeEnd', label: 'Last day', placeholder: 'yyyy-mm-dd hh:mm:ss' },
                { name: 'ownerLoginName', label: 'Owner' }
            ] },
            { id: 'SCH3', label: 'Enable or disable a schedule', kind: 'script', priority: 'P2', description: 'sp_update_schedule @enabled = 1 or 0.', params: [
                { name: 'scheduleName', label: 'Schedule', required: true },
                { name: 'enabled', label: 'Enabled', required: true }
            ] },
            { id: 'SCH4', label: 'Change a schedule', kind: 'script', priority: 'P2', description: 'sp_update_schedule with its frequency and window; a new name is optional.', params: [
                { name: 'scheduleName', label: 'Schedule', required: true },
                { name: 'newName', label: 'New name', placeholder: '(unchanged)' },
                { name: 'enabled', label: 'Enabled', required: true },
                { name: 'freqType', label: 'Runs', required: true },
                { name: 'freqRelativeInterval', label: 'Which one' },
                { name: 'freqInterval', label: 'Every (days)' },
                { name: 'freqRecurrenceFactor', label: 'Every (weeks)' },
                { name: 'freqSubdayType', label: 'In the day', required: true },
                { name: 'freqSubdayInterval', label: 'Repeat every' },
                { name: 'dayEnd', label: 'Until, each day', placeholder: '23:59:59' },
                { name: 'activeStart', label: 'First day, and time in the day', required: true, placeholder: 'yyyy-mm-dd hh:mm:ss' },
                { name: 'activeEnd', label: 'Last day', placeholder: 'yyyy-mm-dd hh:mm:ss' },
                { name: 'ownerLoginName', label: 'Owner' }
            ] },
            { id: 'SCH5', label: 'Delete a schedule', kind: 'script', priority: 'P2', description: 'sp_delete_schedule; force delete detaches the schedule from the jobs that use it first.', params: [
                { name: 'scheduleName', label: 'Schedule', required: true },
                { name: 'forceDelete', label: 'Detach from jobs (force delete)' }
            ] }
        ]
    },
    {
        id: 'multiserver',
        label: 'Multi Server Administration',
        actions: [
            { id: 'MSX1', notOnAzureSqlMi: true, label: 'MSX / TSX state', kind: 'report', priority: 'P2', description: 'Server role (MSX properties), target servers, target groups and targeted jobs.' },
            { id: 'MSX2', notOnAzureSqlMi: true, label: 'Enlist this server as a target', kind: 'script', priority: 'P3', description: 'sp_msx_enlist: enrolls this server as a target server of a master server.', params: [
                { name: 'msxServerName', label: 'Master server', required: true, placeholder: 'MSX01' },
                { name: 'location', label: 'Location', placeholder: '(optional)' }
            ] },
            { id: 'MSX3', notOnAzureSqlMi: true, label: 'Defect from the master server', kind: 'script', priority: 'P3', description: 'sp_msx_defect; forced defection drops the enlistment even when the master is unreachable.', params: [
                { name: 'forcedDefection', label: 'Forced defection', required: true }
            ] },
            { id: 'MSX4', notOnAzureSqlMi: true, label: 'Set the MSX account', kind: 'script', priority: 'P3', description: 'sp_msx_set_account: sets the credential the Agent uses to reach the master server.', params: [
                { name: 'credentialName', label: 'Credential', required: true }
            ] },
            { id: 'MSX5', notOnAzureSqlMi: true, label: 'Add, rename or delete a target server group', kind: 'script', priority: 'P3', description: 'sp_add_targetservergroup, sp_update_targetservergroup or sp_delete_targetservergroup.', params: [
                { name: 'action', label: 'Action', required: true },
                { name: 'targetGroup', label: 'Group' },
                { name: 'groupName', label: 'Group name', placeholder: 'Reporting servers' },
                { name: 'newName', label: 'New name', placeholder: 'New group name' }
            ] },
            { id: 'MSX6', notOnAzureSqlMi: true, label: 'Change target server group members', kind: 'script', priority: 'P3', description: 'sp_add_targetsvrgrp_member or sp_delete_targetsvrgrp_member for one group and one target server.', params: [
                { name: 'action', label: 'Action', required: true },
                { name: 'groupName', label: 'Group', required: true },
                { name: 'targetServer', label: 'Target server', required: true }
            ] },
            { id: 'MSX7', notOnAzureSqlMi: true, label: 'Apply or remove a job on target servers', kind: 'script', priority: 'P3', description: 'sp_apply_job_to_targets or sp_remove_job_from_targets for target groups and/or target servers.', params: [
                { name: 'jobName', label: 'Job', required: true },
                { name: 'operation', label: 'Operation', required: true },
                { name: 'targetGroup', label: 'Target group' },
                { name: 'targetServers', label: 'Target servers (comma separated)', placeholder: 'SRV1, SRV2' }
            ] },
            { id: 'MSX8', notOnAzureSqlMi: true, label: 'Resynchronize a target server', kind: 'script', priority: 'P3', description: 'sp_resync_targetserver: marks the target server for resynchronization.', params: [
                { name: 'targetServer', label: 'Target server', required: true }
            ] },
            { id: 'MSX9', notOnAzureSqlMi: true, label: 'Delete a target server', kind: 'script', priority: 'P3', description: 'sp_delete_targetserver, clearing the download list and posting the defection when chosen.', params: [
                { name: 'targetServer', label: 'Target server', required: true },
                { name: 'clearDownloadlist', label: 'Clear the download list' },
                { name: 'postDefection', label: 'Post the defection' }
            ] }
        ]
    }
];

// === Option lists shared by the controls ====================================
// Closed lists of the Agent parameters, with the values the msdb procedures
// expect and their label in the form. Plain arrays and objects: never mutated.

const AGENT_YES_NO = [{ value: '1', label: 'Yes' }, { value: '0', label: 'No' }];
const AGENT_YES_NO_UNCHANGED = [{ value: '', label: '(unchanged)' }].concat(AGENT_YES_NO);
const AGENT_NOTIFY_LEVEL = [
    { value: '0', label: 'Never' }, { value: '1', label: 'On success' },
    { value: '2', label: 'On failure' }, { value: '3', label: 'On completion' }
];
const AGENT_DELETE_LEVEL = [
    { value: '0', label: 'Never' }, { value: '1', label: 'On success' },
    { value: '2', label: 'On failure' }, { value: '3', label: 'Always' }
];
const AGENT_STEP_ACTION = [
    { value: '1', label: 'Quit with success' }, { value: '2', label: 'Quit with failure' },
    { value: '3', label: 'Go to next step' }, { value: '4', label: 'Go to step' }
];
const AGENT_NOTIFICATION_METHOD = [
    { value: '1', label: 'E-mail' }, { value: '2', label: 'Pager' },
    { value: '4', label: 'Net send' }, { value: '7', label: 'All' }
];
const AGENT_INCLUDE_EVENT_DESCRIPTION = [
    { value: '0', label: 'None' }, { value: '1', label: 'E-mail' },
    { value: '2', label: 'Pager' }, { value: '4', label: 'Net send' },
    { value: '7', label: 'All' }
];
const AGENT_INCLUDE_EVENT_DESCRIPTION_UNCHANGED = [{ value: '', label: '(unchanged)' }].concat(AGENT_INCLUDE_EVENT_DESCRIPTION);
const AGENT_FREQ_TYPE = [
    { value: '1', label: 'One time' }, { value: '4', label: 'Daily' },
    { value: '8', label: 'Weekly' }, { value: '16', label: 'Monthly' },
    { value: '32', label: 'Monthly relative' }, { value: '64', label: 'When SQL Server Agent starts' },
    { value: '128', label: 'When the computer starts idle' }
];
const AGENT_SUBDAY_TYPE = [
    { value: '1', label: 'Once' }, { value: '2', label: 'Every few seconds' },
    { value: '4', label: 'Every few minutes' }, { value: '8', label: 'Every few hours' }
];
const AGENT_RELATIVE_INTERVAL = [
    { value: '1', label: 'First' }, { value: '2', label: 'Second' },
    { value: '4', label: 'Third' }, { value: '8', label: 'Fourth' },
    { value: '16', label: 'Last' }
];
const AGENT_PAGER_DAYS = [
    { value: '127', label: 'Every day' }, { value: '62', label: 'Weekdays (Monday to Friday)' },
    { value: '65', label: 'Weekends (Saturday, Sunday)' }, { value: '0', label: 'None' }
];
const AGENT_PAGER_DAYS_UNCHANGED = [{ value: '', label: '(unchanged)' }].concat(AGENT_PAGER_DAYS);
const AGENT_GRANT_REVOKE = [{ value: 'GRANT', label: 'Grant' }, { value: 'REVOKE', label: 'Revoke' }];
const AGENT_CATEGORY_TYPE = [
    { value: 'LOCAL', label: 'LOCAL' }, { value: 'MULTI-SERVER', label: 'MULTI-SERVER' },
    { value: 'NONE', label: 'NONE (alerts and operators)' }
];
const AGENT_FIXED_SERVER_ROLES = ['sysadmin', 'serveradmin', 'securityadmin', 'processadmin', 'setupadmin', 'bulkadmin', 'diskadmin', 'dbcreator'];
const AGENT_MSDB_ROLES = ['SQLAgentUserRole', 'SQLAgentReaderRole', 'SQLAgentOperatorRole'];

const AGENT_RELATIVE_DAY = [
    { value: '1', label: 'Sunday' }, { value: '2', label: 'Monday' }, { value: '3', label: 'Tuesday' }, { value: '4', label: 'Wednesday' },
    { value: '5', label: 'Thursday' }, { value: '6', label: 'Friday' }, { value: '7', label: 'Saturday' },
    { value: '8', label: 'Day' }, { value: '9', label: 'Weekday' }, { value: '10', label: 'Weekend day' }
];

// The fields change with the kind of schedule: `freqInterval` is a number of days, the days of the
// week, a day of the month or the day of "the last Friday".
function scheduleControls() {
    const dated = { param: 'freqType', equals: ['4', '8', '16', '32'] };
    return {
        enabled: { type: 'select', value: '1', options: AGENT_YES_NO },
        freqType: { type: 'select', value: '4', options: AGENT_FREQ_TYPE },
        freqInterval: {
            type: 'number', min: 1, max: 365, step: 1, value: '1', required: true, when: dated,
            variants: { by: 'freqType', cases: {
                8: { label: 'Days', type: 'days', value: '2' },
                16: { label: 'Day of the month', max: 31 },
                32: { label: 'Day', type: 'select', options: AGENT_RELATIVE_DAY, value: '1' }
            } }
        },
        freqSubdayType: { type: 'select', value: '1', options: AGENT_SUBDAY_TYPE, when: dated },
        freqSubdayInterval: {
            type: 'number', min: 1, max: 999, step: 1, value: '1', required: true, when: { param: 'freqSubdayType', equals: ['2', '4', '8'] },
            variants: { by: 'freqSubdayType', cases: { 2: { label: 'Every (seconds)' }, 4: { label: 'Every (minutes)' }, 8: { label: 'Every (hours)' } } }
        },
        dayEnd: { when: { param: 'freqSubdayType', equals: ['2', '4', '8'] } },
        freqRelativeInterval: { type: 'select', value: '1', options: AGENT_RELATIVE_INTERVAL, when: { param: 'freqType', equals: ['32'] } },
        freqRecurrenceFactor: {
            type: 'number', min: 1, max: 999, step: 1, value: '1', when: { param: 'freqType', equals: ['8', '16', '32'] },
            variants: { by: 'freqType', cases: { 16: { label: 'Every (months)' }, 32: { label: 'Every (months)' } } }
        },
        activeStart: { mask: 'datetime', required: true, today: true, placeholder: 'yyyy-mm-dd hh:mm:ss' },
        activeEnd: { mask: 'datetime', placeholder: 'yyyy-mm-dd hh:mm:ss' },
        ownerLoginName: { type: 'select', source: 'logins', emptyLabel: '(default owner)' }
    };
}

function stepControls() {
    return {
        subsystem: { type: 'select', source: 'subsystems', value: 'TSQL' },
        databaseName: {
            type: 'select', source: 'databases', defaultToCurrentDatabase: true, emptyLabel: '(default database)',
            when: { param: 'subsystem', equals: ['TSQL', 'ANALYSISQUERY', 'ANALYSISCOMMAND'] }
        },
        command: { type: 'textarea', rows: 5 },
        onSuccessAction: { type: 'select', value: '1', options: AGENT_STEP_ACTION },
        onSuccessStepId: { type: 'number', min: 1, max: 999, step: 1, when: { param: 'onSuccessAction', equals: ['4'] } },
        onFailAction: { type: 'select', value: '2', options: AGENT_STEP_ACTION },
        onFailStepId: { type: 'number', min: 1, max: 999, step: 1, when: { param: 'onFailAction', equals: ['4'] } },
        retryAttempts: { type: 'number', min: 0, max: 100, step: 1, value: '0' },
        retryInterval: { type: 'number', min: 0, max: 9999, step: 1, value: '1' },
        outputFile: {},
        proxyName: { type: 'select', source: 'proxies', emptyLabel: '(none)' }
    };
}

// === Parameter controls =====================================================
// The type and options of each parameter, indexed by ACTION.param, merged into
// the catalog below: sources name a server-fed list (see AgentHandlers), options
// are closed lists, when hides a field that only one value of another needs, and
// variants swap a definition on another parameter (CAT2, PRX6, ...).

const SELECT_JOBS = { type: 'select', source: 'jobs' };
const SELECT_OPERATORS = { type: 'select', source: 'operators' };
const SELECT_ALERTS = { type: 'select', source: 'alerts' };
const SELECT_SCHEDULES = { type: 'select', source: 'schedules' };

const AGENT_PARAM_CONTROLS = {
    'SVC2.autoStart': { type: 'select', options: AGENT_YES_NO_UNCHANGED },
    'SVC2.sqlserverRestart': { type: 'select', options: AGENT_YES_NO_UNCHANGED },
    'SVC2.jobhistoryMaxRows': { type: 'number', min: 1, max: 2147483647, step: 1 },
    'SVC2.jobhistoryMaxRowsPerJob': { type: 'number', min: 1, max: 2147483647, step: 1 },
    'SVC2.errorloggingLevel': { type: 'number', min: 1, max: 4, step: 1 },
    'SVC2.monitorAutostart': { type: 'select', options: AGENT_YES_NO_UNCHANGED },
    'SVC2.jobShutdownTimeout': { type: 'number', min: 0, max: 86400, step: 1 },
    'SVC2.useDatabasemail': { type: 'select', options: AGENT_YES_NO_UNCHANGED },
    'SVC2.sysadminOnly': { type: 'select', options: AGENT_YES_NO_UNCHANGED },
    'SVC3.enabled': { type: 'select', value: '1', options: AGENT_YES_NO },
    'SVC4.action': { type: 'select', value: 'START', options: [
        { value: 'START', label: 'Start' }, { value: 'STOP', label: 'Stop' }, { value: 'RESTART', label: 'Restart' }
    ] },

    'JOB1.top': { type: 'number', min: 1, max: 500, step: 1, value: '100' },
    'JOB2.jobName': SELECT_JOBS,
    'JOB3.jobName': SELECT_JOBS,
    'JOB4.jobName': SELECT_JOBS,
    'JOB4.status': { type: 'select', value: 'ALL', options: [
        { value: 'ALL', label: 'All' }, { value: 'SUCCEEDED', label: 'Succeeded' },
        { value: 'FAILED', label: 'Failed' }, { value: 'IN_PROGRESS', label: 'In progress' }
    ] },
    'JOB4.top': { type: 'number', min: 1, max: 2000, step: 1, value: '100' },
    'JOB4.hours': { type: 'number', min: 0, max: 8760, step: 1, value: '0' },
    'JOB5.jobName': SELECT_JOBS,
    'JOB6.jobName': SELECT_JOBS,
    'JOB7.enabled': { type: 'select', value: '1', options: AGENT_YES_NO },
    'JOB7.ownerLoginName': { type: 'select', source: 'logins', emptyLabel: '(default: current login)' },
    'JOB7.categoryName': { type: 'select', source: 'jobCategories', emptyLabel: '(default category)' },
    'JOB8.jobName': SELECT_JOBS,
    'JOB8.categoryName': { type: 'select', source: 'jobCategories', emptyLabel: '(unchanged)' },
    'JOB8.ownerLoginName': { type: 'select', source: 'logins', emptyLabel: '(unchanged)' },
    'JOB8.enabled': { type: 'select', options: AGENT_YES_NO_UNCHANGED },
    'JOB9.jobName': SELECT_JOBS,
    'JOB9.enabled': { type: 'select', value: '1', options: AGENT_YES_NO },
    'JOB10.jobName': SELECT_JOBS,
    'JOB10.stepName': { type: 'select', source: 'jobStepNames', dependsOn: 'jobName', emptyLabel: '(first step)' },
    'JOB11.jobName': SELECT_JOBS,
    'JOB12.jobName': SELECT_JOBS,
    'JOB12.deleteHistory': { type: 'select', value: '1', options: AGENT_YES_NO },
    'JOB12.deleteUnusedSchedule': { type: 'select', value: '1', options: AGENT_YES_NO },
    'JOB13.jobName': SELECT_JOBS,
    'JOB14.jobName': SELECT_JOBS,
    'JOB14.stepId': { type: 'select', source: 'jobSteps', dependsOn: 'jobName' },
    'JOB15.jobName': SELECT_JOBS,
    'JOB15.stepId': { type: 'select', source: 'jobSteps', dependsOn: 'jobName' },
    'JOB16.jobName': SELECT_JOBS,
    'JOB16.notifyLevelEventlog': { type: 'select', value: '0', options: AGENT_NOTIFY_LEVEL },
    'JOB16.notifyLevelEmail': { type: 'select', value: '0', options: AGENT_NOTIFY_LEVEL },
    'JOB16.notifyLevelPage': { type: 'select', value: '0', options: AGENT_NOTIFY_LEVEL },
    'JOB16.notifyLevelNetsend': { type: 'select', value: '0', options: AGENT_NOTIFY_LEVEL },
    'JOB16.notifyEmailOperatorName': {
        type: 'select', source: 'operators', emptyLabel: '(none)',
        when: { param: 'notifyLevelEmail', equals: ['1', '2', '3'] }
    },
    'JOB16.notifyPageOperatorName': {
        type: 'select', source: 'operators', emptyLabel: '(none)',
        when: { param: 'notifyLevelPage', equals: ['1', '2', '3'] }
    },
    'JOB16.notifyNetsendOperatorName': {
        type: 'select', source: 'operators', emptyLabel: '(none)',
        when: { param: 'notifyLevelNetsend', equals: ['1', '2', '3'] }
    },
    'JOB16.deleteLevel': { type: 'select', value: '0', options: AGENT_DELETE_LEVEL },
    'JOB17.jobName': SELECT_JOBS,
    'JOB17.stepId': { type: 'select', source: 'jobSteps', dependsOn: 'jobName', emptyLabel: '(all steps)' },
    'JOB18.jobName': SELECT_JOBS,
    'JOB18.scheduleName': SELECT_SCHEDULES,
    'JOB19.jobName': SELECT_JOBS,
    'JOB19.scheduleName': SELECT_SCHEDULES,
    'JOB20.jobName': SELECT_JOBS,
    'JOB20.oldestDate': { mask: 'datetime', placeholder: 'yyyy-mm-dd hh:mm:ss' },
    'JOB21.operation': { type: 'select', value: 'ADD', options: [
        { value: 'ADD', label: 'Add a target server' }, { value: 'DELETE', label: 'Remove a target server' },
        { value: 'APPLY', label: 'Apply the job to targets' }, { value: 'REMOVE', label: 'Remove the job from targets' }
    ] },
    'JOB21.jobName': SELECT_JOBS,
    'JOB21.serverName': { when: { param: 'operation', equals: ['ADD', 'DELETE'] } },
    'JOB21.targetGroup': { type: 'select', source: 'targetGroups', emptyLabel: '(any group)', when: { param: 'operation', equals: ['APPLY', 'REMOVE'] } },
    'JOB21.targetServers': { when: { param: 'operation', equals: ['APPLY', 'REMOVE'] } },

    'JOB22.jobName': { type: 'select', source: 'jobs', emptyLabel: '(a new job)' },

    'JAM3.hours': { type: 'select', value: '24', options: [
        { value: '6', label: 'Last 6 hours' }, { value: '12', label: 'Last 12 hours' }, { value: '24', label: 'Last 24 hours' },
        { value: '72', label: 'Last 3 days' }, { value: '168', label: 'Last 7 days' }
    ] },

    'OP2.operatorName': SELECT_OPERATORS,
    'OP3.enabled': { type: 'select', value: '1', options: AGENT_YES_NO },
    'OP3.pagerDays': { type: 'select', value: '127', options: AGENT_PAGER_DAYS },
    'OP3.pagerStart': { mask: 'datetime', placeholder: 'yyyy-mm-dd hh:mm:ss' },
    'OP3.pagerEnd': { mask: 'datetime', placeholder: 'yyyy-mm-dd hh:mm:ss' },
    'OP3.categoryName': { type: 'select', source: 'operatorCategories', emptyLabel: '(default category)' },
    'OP4.operatorName': SELECT_OPERATORS,
    'OP4.enabled': { type: 'select', options: AGENT_YES_NO_UNCHANGED },
    'OP4.pagerDays': { type: 'select', options: AGENT_PAGER_DAYS_UNCHANGED },
    'OP4.pagerStart': { mask: 'datetime', placeholder: 'yyyy-mm-dd hh:mm:ss' },
    'OP4.pagerEnd': { mask: 'datetime', placeholder: 'yyyy-mm-dd hh:mm:ss' },
    'OP4.categoryName': { type: 'select', source: 'operatorCategories', emptyLabel: '(unchanged)' },
    'OP5.operatorName': SELECT_OPERATORS,
    'OP5.reassignTo': { type: 'select', source: 'operators', emptyLabel: '(none)' },
    'OP6.operatorName': SELECT_OPERATORS,
    'OP6.body': { type: 'textarea', rows: 4 },

    'AL2.alertName': SELECT_ALERTS,
    'AL3.alertType': { type: 'select', value: 'SQL', options: ['SQL', 'PERFORMANCE', 'WMI'] },
    'AL3.severity': { type: 'number', min: 1, max: 25, step: 1, when: { param: 'alertType', equals: ['SQL'] } },
    'AL3.messageId': { type: 'number', min: 0, max: 2147483647, step: 1, when: { param: 'alertType', equals: ['SQL'] } },
    'AL3.performanceCondition': { type: 'textarea', rows: 2, when: { param: 'alertType', equals: ['PERFORMANCE'] } },
    'AL3.wmiNamespace': { when: { param: 'alertType', equals: ['WMI'] } },
    'AL3.wmiQuery': { type: 'textarea', rows: 3, when: { param: 'alertType', equals: ['WMI'] } },
    'AL3.enabled': { type: 'select', value: '1', options: AGENT_YES_NO },
    'AL3.delayBetweenResponses': { type: 'number', min: 0, max: 2147483647, step: 1, value: '60' },
    'AL3.includeEventDescriptionIn': { type: 'select', value: '7', options: AGENT_INCLUDE_EVENT_DESCRIPTION },
    'AL3.notificationMessage': { type: 'textarea', rows: 3 },
    'AL3.databaseName': { type: 'select', source: 'databases', emptyLabel: '(any database)', when: { param: 'alertType', equals: ['SQL'] } },
    'AL3.eventDescriptionKeyword': { when: { param: 'alertType', equals: ['SQL'] } },
    'AL3.jobName': { type: 'select', source: 'jobs', emptyLabel: '(none)' },
    'AL3.raiseSnmpTrap': { type: 'select', value: '0', options: AGENT_YES_NO },
    'AL3.categoryName': { type: 'select', source: 'alertCategories', emptyLabel: '(default category)' },
    'AL3.operatorName': { type: 'select', source: 'operators', emptyLabel: '(none)' },
    'AL3.notificationMethod': { type: 'select', value: '1', options: AGENT_NOTIFICATION_METHOD },
    'AL4.alertName': SELECT_ALERTS,
    'AL4.enabled': { type: 'select', value: '1', options: AGENT_YES_NO },
    'AL5.alertName': SELECT_ALERTS,
    'AL5.alertType': { type: 'select', value: 'SQL', options: ['SQL', 'PERFORMANCE', 'WMI'] },
    'AL5.severity': { type: 'number', min: 1, max: 25, step: 1, when: { param: 'alertType', equals: ['SQL'] } },
    'AL5.messageId': { type: 'number', min: 0, max: 2147483647, step: 1, when: { param: 'alertType', equals: ['SQL'] } },
    'AL5.performanceCondition': { type: 'textarea', rows: 2, when: { param: 'alertType', equals: ['PERFORMANCE'] } },
    'AL5.wmiNamespace': { when: { param: 'alertType', equals: ['WMI'] } },
    'AL5.wmiQuery': { type: 'textarea', rows: 3, when: { param: 'alertType', equals: ['WMI'] } },
    'AL5.enabled': { type: 'select', options: AGENT_YES_NO_UNCHANGED },
    'AL5.delayBetweenResponses': { type: 'number', min: 0, max: 2147483647, step: 1 },
    'AL5.includeEventDescriptionIn': { type: 'select', options: AGENT_INCLUDE_EVENT_DESCRIPTION_UNCHANGED },
    'AL5.notificationMessage': { type: 'textarea', rows: 3 },
    'AL5.databaseName': { type: 'select', source: 'databases', emptyLabel: '(unchanged)', when: { param: 'alertType', equals: ['SQL'] } },
    'AL5.eventDescriptionKeyword': { when: { param: 'alertType', equals: ['SQL'] } },
    'AL5.jobName': { type: 'select', source: 'jobs', emptyLabel: '(unchanged)' },
    'AL5.raiseSnmpTrap': { type: 'select', options: AGENT_YES_NO_UNCHANGED },
    'AL5.categoryName': { type: 'select', source: 'alertCategories', emptyLabel: '(unchanged)' },
    'AL6.alertName': SELECT_ALERTS,
    'AL7.alertName': SELECT_ALERTS,
    'AL7.operatorName': SELECT_OPERATORS,
    'AL7.method': { type: 'select', value: '1', options: AGENT_NOTIFICATION_METHOD },
    'AL8.alertName': SELECT_ALERTS,
    'AL8.operatorName': SELECT_OPERATORS,

    'PRX3.enabled': { type: 'select', value: '1', options: AGENT_YES_NO },
    'PRX3.credentialName': { type: 'select', source: 'credentials', emptyLabel: '(none)' },
    'PRX4.proxyName': { type: 'select', source: 'proxies' },
    'PRX4.enabled': { type: 'select', options: AGENT_YES_NO_UNCHANGED },
    'PRX4.credentialName': { type: 'select', source: 'credentials', emptyLabel: '(unchanged)' },
    'PRX5.proxyName': { type: 'select', source: 'proxies' },
    'PRX6.proxyName': { type: 'select', source: 'proxies' },
    'PRX6.action': { type: 'select', value: 'GRANT', options: AGENT_GRANT_REVOKE },
    'PRX6.principalType': { type: 'select', value: 'LOGIN', options: ['LOGIN', 'FIXED_SERVER_ROLE', 'MSDB_ROLE'] },
    'PRX6.loginName': { type: 'select', source: 'logins', required: true, when: { param: 'principalType', equals: ['LOGIN'] } },
    'PRX6.fixedServerRole': { type: 'select', options: AGENT_FIXED_SERVER_ROLES, required: true, when: { param: 'principalType', equals: ['FIXED_SERVER_ROLE'] } },
    'PRX6.msdbRole': { type: 'select', options: AGENT_MSDB_ROLES, required: true, when: { param: 'principalType', equals: ['MSDB_ROLE'] } },
    'PRX7.proxyName': { type: 'select', source: 'proxies' },
    'PRX7.action': { type: 'select', value: 'GRANT', options: AGENT_GRANT_REVOKE },
    'PRX7.subsystem': { type: 'select', source: 'subsystems' },
    'CRD2.credentialName': { type: 'select', source: 'credentials' },
    'CRD3.credentialName': { type: 'select', source: 'credentials' },

    'LOG2.log': { type: 'number', min: 0, max: 9, step: 1, value: '0' },
    'LOG2.hours': { type: 'number', min: 0, max: 8760, step: 1, value: '24' },

    'CAT2.action': { type: 'select', value: 'ADD', options: [
        { value: 'ADD', label: 'Add' }, { value: 'RENAME', label: 'Rename' }, { value: 'DELETE', label: 'Delete' }
    ] },
    'CAT2.categoryClass': { type: 'select', value: 'JOB', options: ['JOB', 'ALERT', 'OPERATOR'] },
    'CAT2.categoryType': { type: 'select', value: 'LOCAL', options: AGENT_CATEGORY_TYPE, when: { param: 'action', equals: ['ADD'] } },
    'CAT2.categoryName': {
        type: 'select', source: 'jobCategories', required: true, when: { param: 'action', equals: ['RENAME', 'DELETE'] },
        variants: { by: 'categoryClass', cases: {
            JOB: { source: 'jobCategories', emptyLabel: 'Choose a job category...' },
            ALERT: { source: 'alertCategories', emptyLabel: 'Choose an alert category...' },
            OPERATOR: { source: 'operatorCategories', emptyLabel: 'Choose an operator category...' }
        } }
    },
    'CAT2.newName': {
        required: true, when: { param: 'action', equals: ['ADD', 'RENAME'] },
        variants: { by: 'action', cases: {
            ADD: { label: 'New category name' }, RENAME: { label: 'New name' }
        } }
    },

    'SCH2.scheduleName': { mask: 'identifier' },
    'SCH2.jobName': { type: 'select', source: 'jobs', emptyLabel: '(not attached)' },
    'SCH3.scheduleName': SELECT_SCHEDULES,
    'SCH3.enabled': { type: 'select', value: '1', options: AGENT_YES_NO },
    'SCH4.scheduleName': SELECT_SCHEDULES,
    'SCH5.scheduleName': SELECT_SCHEDULES,
    'SCH5.forceDelete': { type: 'select', value: '1', options: AGENT_YES_NO },

    'MSX2.msxServerName': { mask: 'identifier' },
    'MSX3.forcedDefection': { type: 'select', value: '0', options: AGENT_YES_NO },
    'MSX4.credentialName': { type: 'select', source: 'credentials' },
    'MSX5.action': { type: 'select', value: 'ADD', options: [
        { value: 'ADD', label: 'Add' }, { value: 'RENAME', label: 'Rename' }, { value: 'DELETE', label: 'Delete' }
    ] },
    'MSX5.targetGroup': { type: 'select', source: 'targetGroups', required: true, when: { param: 'action', equals: ['RENAME', 'DELETE'] } },
    'MSX5.groupName': { required: true, when: { param: 'action', equals: ['ADD'] } },
    'MSX5.newName': { required: true, when: { param: 'action', equals: ['RENAME'] } },
    'MSX6.action': { type: 'select', value: 'ADD', options: [
        { value: 'ADD', label: 'Add member' }, { value: 'REMOVE', label: 'Remove member' }
    ] },
    'MSX6.groupName': { type: 'select', source: 'targetGroups' },
    'MSX6.targetServer': { type: 'select', source: 'targetServers' },
    'MSX7.jobName': SELECT_JOBS,
    'MSX7.operation': { type: 'select', value: 'APPLY', options: [
        { value: 'APPLY', label: 'Apply the job to targets' }, { value: 'REMOVE', label: 'Remove the job from targets' }
    ] },
    'MSX7.targetGroup': { type: 'select', source: 'targetGroups', emptyLabel: '(any group)' },
    'MSX8.targetServer': { type: 'select', source: 'targetServers' },
    'MSX9.targetServer': { type: 'select', source: 'targetServers' },
    'MSX9.clearDownloadlist': { type: 'select', value: '1', options: AGENT_YES_NO },
    'MSX9.postDefection': { type: 'select', value: '1', options: AGENT_YES_NO }
};

for (const action of AGENT_GROUPS.flatMap(group => group.actions)) {
    if (action.id === 'JOB7') {
        Object.assign(AGENT_PARAM_CONTROLS, prefixControls('JOB7', stepControls()));
    }
    if (action.id === 'JOB13') {
        Object.assign(AGENT_PARAM_CONTROLS, prefixControls('JOB13', stepControls()));
    }
    if (action.id === 'JOB14') {
        const controls = prefixControls('JOB14', stepControls());
        controls['JOB14.stepName'] = {};
        controls['JOB14.outputFile'] = {};
        Object.assign(AGENT_PARAM_CONTROLS, controls);
    }
    if (action.id === 'SCH2') {
        Object.assign(AGENT_PARAM_CONTROLS, prefixControls('SCH2', scheduleControls()));
        AGENT_PARAM_CONTROLS['SCH2.scheduleName'] = { mask: 'identifier' };
    }
    if (action.id === 'SCH4') {
        Object.assign(AGENT_PARAM_CONTROLS, prefixControls('SCH4', scheduleControls()));
        AGENT_PARAM_CONTROLS['SCH4.newName'] = {};
    }
}

function prefixControls(actionId, controls) {
    const out = {};
    for (const name of Object.keys(controls)) out[actionId + '.' + name] = controls[name];
    return out;
}

for (const group of AGENT_GROUPS) {
    for (const action of group.actions) {
        for (const param of action.params || []) {
            const control = AGENT_PARAM_CONTROLS[action.id + '.' + param.name];
            if (control) Object.assign(param, control);
        }
    }
}

// === Input masks ============================================================
// Names typed in a field (new job, step, operator, alert, proxy, credential,
// schedule, category, server group) are SQL Server names: 'identifier' keeps
// them to 128 characters without control characters. Paths stay plain text: a
// server path has no local picker.

const AGENT_IDENTIFIER_PARAMS = [
    'SVC4.serviceName', 'JOB6.newJobName', 'JOB7.newJobName', 'JOB7.stepName', 'JOB8.newName',
    'JOB13.stepName', 'JOB14.stepName', 'JOB21.serverName', 'OP3.operatorName', 'OP4.newName',
    'AL3.alertName', 'AL5.newName', 'PRX3.proxyName', 'PRX4.newName', 'CRD1.credentialName',
    'CAT2.newName', 'SCH2.scheduleName', 'SCH4.newName', 'MSX2.msxServerName', 'MSX5.groupName', 'MSX5.newName'
];

for (const key of AGENT_IDENTIFIER_PARAMS) {
    const [id, name] = key.split('.');
    const action = AGENT_GROUPS.flatMap(group => group.actions).find(item => item.id === id);
    const param = action && (action.params || []).find(item => item.name === name);
    if (!param) throw new Error('Agent catalogue: unknown parameter ' + key);
    param.mask = 'identifier';
}

// === Categories ============================================================
// The catalogue is grouped by object (Service Agent, Jobs, Alerts...). Each
// action also belongs to a category - what it is for - so the tab can be read
// by category as well as by object or by type (report / script).

const AGENT_CATEGORIES = [
    { id: 'service', label: 'Service & configuration' },
    { id: 'jobs', label: 'Jobs & schedules' },
    { id: 'monitoring', label: 'Monitoring & diagnostics' },
    { id: 'alerting', label: 'Alerts & notifications' },
    { id: 'security', label: 'Proxies & credentials' },
    { id: 'multiserver', label: 'Multi-server administration' }
];

// The category of an action follows its group; the job history and the step log
// are diagnostics, so those two sit with monitoring.
const AGENT_CATEGORY_BY_GROUP = {
    service: 'service',
    jobs: 'jobs',
    activity: 'monitoring',
    operators: 'alerting',
    alerts: 'alerting',
    proxies: 'security',
    errorlog: 'monitoring',
    categories: 'jobs',
    schedules: 'jobs',
    multiserver: 'multiserver'
};
const AGENT_CATEGORY_EXCEPTIONS = {
    JOB4: 'monitoring',
    JOB17: 'monitoring'
};

// The forms that start from what the server holds (database/agentCurrent.js), and the fields
// that name it.
const AGENT_CURRENT = {
    SVC2: [], JOB8: ['jobName'], JOB9: ['jobName'], JOB14: ['jobName', 'stepId'], JOB16: ['jobName'], OP4: ['operatorName'], AL4: ['alertName'], AL5: ['alertName'],
    PRX4: ['proxyName'], CRD2: ['credentialName'], SCH3: ['scheduleName'], SCH4: ['scheduleName']
};

// The forms that say in words what their schedule does, and when it runs next.
const AGENT_SCHEDULE_FORMS = new Set(['SCH2', 'SCH4']);

for (const group of AGENT_GROUPS) {
    for (const action of group.actions) {
        if (AGENT_SCHEDULE_FORMS.has(action.id)) action.preview = 'schedule';
        if (AGENT_CURRENT[action.id]) action.current = AGENT_CURRENT[action.id];
        // The Agent belongs to the instance: no report changes with the selected database.
        action.serverLevel = true;
        action.category = AGENT_CATEGORY_EXCEPTIONS[action.id] || AGENT_CATEGORY_BY_GROUP[group.id];
    }
}

// === The forms of the job editor ============================================
// Parts of one screen (webview/agentJobEditor.js), not actions of the catalogue: their fields are
// those of the actions that change one thing at a time.

function editorParams(actionId, controls, left) {
    const action = AGENT_GROUPS.flatMap(group => group.actions).find(item => item.id === actionId);
    return action.params.filter(param => !left.includes(param.name)).map(param => Object.assign({}, param, controls[param.name]));
}

const AGENT_JOB_FORMS = [
    { id: 'JOB22P', params: [
        { name: 'jobName', label: 'Name', required: true, mask: 'identifier', placeholder: 'Nightly load' },
        { name: 'enabled', label: 'Enabled', type: 'select', value: '1', options: AGENT_YES_NO },
        { name: 'categoryName', label: 'Category', type: 'select', source: 'jobCategories', emptyLabel: '(default category)' },
        { name: 'ownerLoginName', label: 'Owner', type: 'select', source: 'logins', emptyLabel: '(default: current login)' },
        { name: 'description', label: 'Description', type: 'textarea', rows: 2 }
    ] },
    { id: 'JOB22N', params: editorParams('JOB16', {}, ['jobName']) },
    { id: 'JOB22S', params: editorParams('JOB13', { command: { type: 'textarea', rows: 10, required: true } }, ['jobName']).map(param => {
        if (param.name === 'databaseName') return Object.assign({}, param, { defaultToCurrentDatabase: false });
        if (param.name !== 'onSuccessStepId' && param.name !== 'onFailStepId') return param;
        return { name: param.name.replace('Id', ''), label: param.label, type: 'select', options: [], required: true, when: param.when };
    }) },
    { id: 'JOB22C', preview: 'schedule', params: editorParams('SCH2', {}, ['jobName']) }
].map(form => Object.assign({ kind: 'script', category: 'jobs', label: '', serverLevel: true }, form));

// Allow unit tests to require() this file; in the webview module is undefined.
if (typeof module !== 'undefined' && module.exports) {
    module.exports = { AGENT_GROUPS, AGENT_CURRENT, AGENT_CATEGORIES, AGENT_PARAM_CONTROLS, AGENT_JOB_FORMS };
}
