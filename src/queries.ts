export const CORE_USAGE_QUERY = `
  query GetCoreUsage($accountTag: String!, $start: Time!, $end: Time!) {
    viewer {
      accounts(filter: { accountTag: $accountTag }) {
        workers: workersInvocationsAdaptive(
          limit: 200
          orderBy: [sum_requests_DESC]
          filter: { datetime_geq: $start, datetime_leq: $end }
        ) {
          dimensions {
            scriptName
          }
          sum {
            requests
            errors
            subrequests
          }
          quantiles {
            cpuTimeP50
            cpuTimeP99
          }
        }
        kv: kvOperationsAdaptiveGroups(
          limit: 20
          filter: { datetime_geq: $start, datetime_leq: $end }
        ) {
          sum {
            requests
          }
          dimensions {
            actionType
          }
        }
        d1: d1QueriesAdaptiveGroups(
          limit: 1
          filter: { datetime_geq: $start, datetime_leq: $end }
        ) {
          sum {
            rowsRead
            rowsWritten
          }
        }
        r2: r2OperationsAdaptiveGroups(
          limit: 100
          filter: { datetime_geq: $start, datetime_leq: $end }
        ) {
          sum {
            requests
          }
          dimensions {
            actionType
          }
        }
        durableObjects: durableObjectsInvocationsAdaptiveGroups(
          limit: 1
          filter: { datetime_geq: $start, datetime_leq: $end }
        ) {
          sum {
            requests
          }
        }
      }
    }
  }
`;

export const SCRIPT_BURST_QUERY = `
  query GetScriptBurst($accountTag: String!, $start: Time!, $end: Time!) {
    viewer {
      accounts(filter: { accountTag: $accountTag }) {
        workers: workersInvocationsAdaptive(
          limit: 200
          orderBy: [sum_requests_DESC]
          filter: { datetime_geq: $start, datetime_leq: $end }
        ) {
          dimensions {
            scriptName
          }
          sum {
            requests
            errors
            subrequests
          }
          quantiles {
            cpuTimeP50
            cpuTimeP99
          }
        }
      }
    }
  }
`;

export const DO_PERIODIC_QUERY = `
  query GetDoPeriodic($accountTag: String!, $start: Time!, $end: Time!) {
    viewer {
      accounts(filter: { accountTag: $accountTag }) {
        durableObjectsPeriodic: durableObjectsPeriodicGroups(
          limit: 1
          filter: { datetime_geq: $start, datetime_leq: $end }
        ) {
          sum {
            activeTime
            cpuTime
            rowsRead
            rowsWritten
          }
        }
      }
    }
  }
`;

export const QUEUES_QUERY = `
  query GetQueuesUsage($accountTag: String!, $start: Time!, $end: Time!) {
    viewer {
      accounts(filter: { accountTag: $accountTag }) {
        queues: queueMessageOperationsAdaptiveGroups(
          limit: 1
          filter: { datetime_geq: $start, datetime_leq: $end }
        ) {
          sum {
            billableOperations
          }
        }
      }
    }
  }
`;

export const QUEUES_BACKLOG_QUERY = `
  query GetQueuesBacklog($accountTag: String!, $start: Time!, $end: Time!) {
    viewer {
      accounts(filter: { accountTag: $accountTag }) {
        queuesBacklog: queuesBacklogAdaptiveGroups(
          limit: 50
          filter: { datetime_geq: $start, datetime_leq: $end }
        ) {
          dimensions {
            queueID
          }
          avg {
            messages
            bytes
          }
        }
      }
    }
  }
`;
