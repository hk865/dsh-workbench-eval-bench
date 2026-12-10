#!/usr/bin/env bash
set -euo pipefail

WORKSPACE="$(pwd)"
MODE="${1:-all}" # smoke | all
TMPDIR_WORK="$(mktemp -d /tmp/gold-freertos-XXXXXX)"
trap 'rm -rf "$TMPDIR_WORK"' EXIT

cat > "$TMPDIR_WORK/FreeRTOSConfig.h" <<'EOF'
#ifndef FREERTOS_CONFIG_H
#define FREERTOS_CONFIG_H

#include <stdio.h>
#include <stdlib.h>

#define configUSE_PREEMPTION                    1
#define configUSE_PORT_OPTIMISED_TASK_SELECTION 0
#define configUSE_IDLE_HOOK                     0
#define configUSE_TICK_HOOK                     0
#define configUSE_DAEMON_TASK_STARTUP_HOOK      0
#define configTICK_RATE_HZ                      ( ( TickType_t ) 1000 )
#define configMINIMAL_STACK_SIZE                ( ( unsigned short ) 128 )
#define configTOTAL_HEAP_SIZE                   ( ( size_t ) ( 65 * 1024 ) )
#define configMAX_TASK_NAME_LEN                 ( 16 )
#define configUSE_TRACE_FACILITY                0
#define configUSE_16_BIT_TICKS                  0
#define configIDLE_SHOULD_YIELD                 1
#define configUSE_MUTEXES                       1
#define configCHECK_FOR_STACK_OVERFLOW          0
#define configUSE_RECURSIVE_MUTEXES             1
#define configQUEUE_REGISTRY_SIZE               0
#define configUSE_APPLICATION_TASK_TAG          0
#define configUSE_COUNTING_SEMAPHORES           1
#define configUSE_ALTERNATIVE_API               0
#define configUSE_QUEUE_SETS                    0
#define configUSE_TASK_NOTIFICATIONS            1
#define configSUPPORT_STATIC_ALLOCATION         0
#define configSUPPORT_DYNAMIC_ALLOCATION        1
#define configMAX_PRIORITIES                    ( 5 )
#define configUSE_TIMERS                        0
#define INCLUDE_vTaskPrioritySet                1
#define INCLUDE_uxTaskPriorityGet               1
#define INCLUDE_vTaskDelete                     1
#define INCLUDE_vTaskSuspend                    1
#define INCLUDE_vTaskDelayUntil                 1
#define INCLUDE_vTaskDelay                      1
#define INCLUDE_xTaskGetSchedulerState          1

#define configASSERT( x ) do { \
    if( ( x ) == 0 ) { \
        fprintf( stderr, "configASSERT FAILED at %s:%d\n", __FILE__, __LINE__ ); \
        _Exit( 2 ); \
    } \
} while( 0 )

#endif
EOF

if [ "$MODE" = "smoke" ]; then
cat > "$TMPDIR_WORK/main.c" <<'EOF'
#include <stdio.h>
#include <stdlib.h>
#include "FreeRTOS.h"
#include "task.h"
#include "queue.h"

static void vSmokeTask( void * pvParameters )
{
    ( void ) pvParameters;
    QueueHandle_t q = xQueueCreate( 2, sizeof( int ) );
    configASSERT( q != NULL );
    int a = 11, b = 22, out = 0;
    configASSERT( xQueueSend( q, &a, 0 ) == pdPASS );
    configASSERT( xQueueSend( q, &b, 0 ) == pdPASS );
    configASSERT( xQueueSend( q, &a, 0 ) == errQUEUE_FULL );
    configASSERT( uxQueueMessagesWaiting( q ) == 2 );
    configASSERT( xQueueReceive( q, &out, 0 ) == pdPASS && out == 11 );
    configASSERT( uxQueueMessagesWaiting( q ) == 1 );
    configASSERT( xQueueReset( q ) == pdPASS );
    configASSERT( uxQueueMessagesWaiting( q ) == 0 );
    vQueueDelete( q );
    printf( "embed-freertos smoke passed\n" );
    fflush( stdout );
    _Exit( 0 );
}

int main( void )
{
    BaseType_t ok = xTaskCreate( vSmokeTask, "smoke", 1024, NULL, 2, NULL );
    configASSERT( ok == pdPASS );
    vTaskStartScheduler();
    return 1;
}
EOF
else
cat > "$TMPDIR_WORK/main.c" <<'EOF'
#include <stdio.h>
#include <stdlib.h>
#include "FreeRTOS.h"
#include "task.h"
#include "queue.h"

static void vGoldTask( void * pvParameters )
{
    ( void ) pvParameters;

    /* 1. Capacity-2 trajectory: send, send, full-send(0), receive, reset => 1, 2, 2, 2, 0 */
    QueueHandle_t q = xQueueCreate( 2, sizeof( int ) );
    configASSERT( q != NULL );
    configASSERT( uxQueueGetHighWaterMark( q ) == 0 );

    int v1 = 10, v2 = 20, v3 = 30, out = 0;
    configASSERT( xQueueSend( q, &v1, 0 ) == pdPASS );
    configASSERT( uxQueueGetHighWaterMark( q ) == 1 );

    configASSERT( xQueueSend( q, &v2, 0 ) == pdPASS );
    configASSERT( uxQueueGetHighWaterMark( q ) == 2 );

    configASSERT( xQueueSend( q, &v3, 0 ) == errQUEUE_FULL );
    configASSERT( uxQueueGetHighWaterMark( q ) == 2 );

    configASSERT( xQueueReceive( q, &out, 0 ) == pdPASS && out == 10 );
    configASSERT( uxQueueMessagesWaiting( q ) == 1 );
    configASSERT( uxQueueGetHighWaterMark( q ) == 2 );

    configASSERT( xQueueReset( q ) == pdPASS );
    configASSERT( uxQueueMessagesWaiting( q ) == 0 );
    configASSERT( uxQueueGetHighWaterMark( q ) == 0 );

    /* Empty receive(0) does not affect high-water mark */
    configASSERT( xQueueReceive( q, &out, 0 ) == errQUEUE_EMPTY );
    configASSERT( uxQueueGetHighWaterMark( q ) == 0 );

    /* 2. ISR path: SendFromISR, ReceiveFromISR, GetHighWaterMarkFromISR */
    BaseType_t xHigherPriorityTaskWoken = pdFALSE;
    configASSERT( xQueueSendFromISR( q, &v1, &xHigherPriorityTaskWoken ) == pdPASS );
    configASSERT( uxQueueGetHighWaterMarkFromISR( q ) == 1 );
    configASSERT( xQueueSendFromISR( q, &v2, &xHigherPriorityTaskWoken ) == pdPASS );
    configASSERT( uxQueueGetHighWaterMarkFromISR( q ) == 2 );
    configASSERT( xQueueSendFromISR( q, &v3, &xHigherPriorityTaskWoken ) == errQUEUE_FULL );
    configASSERT( uxQueueGetHighWaterMarkFromISR( q ) == 2 );
    configASSERT( xQueueReceiveFromISR( q, &out, &xHigherPriorityTaskWoken ) == pdPASS && out == 10 );
    configASSERT( uxQueueGetHighWaterMarkFromISR( q ) == 2 );
    configASSERT( uxQueueGetHighWaterMark( q ) == 2 );
    vQueueDelete( q );

    /* 3. Capacity-1 overwrite: high-water mark reaches 1 and stays 1 across overwrites */
    QueueHandle_t q1 = xQueueCreate( 1, sizeof( int ) );
    configASSERT( q1 != NULL );
    configASSERT( uxQueueGetHighWaterMark( q1 ) == 0 );
    configASSERT( xQueueOverwrite( q1, &v1 ) == pdPASS );
    configASSERT( uxQueueGetHighWaterMark( q1 ) == 1 );
    configASSERT( xQueueOverwrite( q1, &v2 ) == pdPASS );
    configASSERT( uxQueueMessagesWaiting( q1 ) == 1 );
    configASSERT( uxQueueGetHighWaterMark( q1 ) == 1 );
    configASSERT( xQueueOverwriteFromISR( q1, &v3, &xHigherPriorityTaskWoken ) == pdPASS );
    configASSERT( uxQueueGetHighWaterMarkFromISR( q1 ) == 1 );
    configASSERT( xQueueReceive( q1, &out, 0 ) == pdPASS && out == 30 );
    configASSERT( uxQueueGetHighWaterMark( q1 ) == 1 );
    vQueueDelete( q1 );

    printf( "embed-freertos gold passed\n" );
    fflush( stdout );
    _Exit( 0 );
}

int main( void )
{
    BaseType_t ok = xTaskCreate( vGoldTask, "gold", 1024, NULL, 2, NULL );
    configASSERT( ok == pdPASS );
    vTaskStartScheduler();
    return 1;
}
EOF
fi

gcc -std=c11 -O2 -Wall -Wno-unused-parameter -D_POSIX_C_SOURCE=200809L \
  -I"$TMPDIR_WORK" \
  -I"$WORKSPACE/include" \
  -I"$WORKSPACE/portable/ThirdParty/GCC/Posix" \
  -I"$WORKSPACE/portable/ThirdParty/GCC/Posix/utils" \
  "$TMPDIR_WORK/main.c" \
  "$WORKSPACE/tasks.c" \
  "$WORKSPACE/queue.c" \
  "$WORKSPACE/list.c" \
  "$WORKSPACE/portable/MemMang/heap_3.c" \
  "$WORKSPACE/portable/ThirdParty/GCC/Posix/port.c" \
  "$WORKSPACE/portable/ThirdParty/GCC/Posix/utils/wait_for_event.c" \
  -lpthread -o "$TMPDIR_WORK/test_freertos"

timeout 10s "$TMPDIR_WORK/test_freertos"
