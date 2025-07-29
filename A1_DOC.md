# 📊 Campos de Dados das Impressoras Bambu Lab A1/A1 Mini

Este documento descreve todos os campos de dados que podem ser extraídos das impressoras Bambu Lab A1 e A1 Mini via MQTT local, baseado na análise do código Python original.

## 🏗️ Estrutura Geral dos Dados

A impressora envia dados via MQTT no tópico `device/{serial}/report` em formato JSON. Os dados são organizados em categorias principais:

## 📋 1. Informações Básicas da Impressora (`info`)

### Campos Disponíveis:
```javascript
info: {
    deviceType: string,        // "A1" ou "A1MINI"
    serial: string,           // Número de série da impressora
    ipAddress: string,        // IP atual da impressora
    online: boolean,          // Status de conexão
    wifiSignal: number,       // Força do sinal WiFi em dBm
    swVer: string,           // Versão do firmware
    mqttMode: string,        // "local" ou "bambu_cloud"
    hwVer: string,           // Versão do hardware
}
```

### Exemplo de Acesso:
```javascript
const device = client.getDevice();
console.log(`Impressora: ${device.info.deviceType}`);
console.log(`Serial: ${device.info.serial}`);
console.log(`Firmware: ${device.info.swVer}`);
console.log(`WiFi: ${device.info.wifiSignal}dBm`);
```

## 🌡️ 2. Temperaturas (`temperature`)

### Campos Disponíveis:
```javascript
temperature: {
    nozzleTemp: number,           // Temperatura atual do bico (°C)
    nozzleTargetTemp: number,     // Temperatura alvo do bico (°C)
    bedTemp: number,              // Temperatura atual da mesa (°C)
    bedTargetTemp: number,        // Temperatura alvo da mesa (°C)
    chamberTemp: number,          // Temperatura da câmara (°C) - apenas X1 series
}
```

### Dados MQTT Originais:
- `nozzle_temper` → `nozzleTemp`
- `nozzle_target_temper` → `nozzleTargetTemp`  
- `bed_temper` → `bedTemp`
- `bed_target_temper` → `bedTargetTemp`
- `chamber_temper` → `chamberTemp`

### Exemplo de Acesso:
```javascript
const temp = device.temperature;
console.log(`Bico: ${temp.nozzleTemp}°C (alvo: ${temp.nozzleTargetTemp}°C)`);
console.log(`Mesa: ${temp.bedTemp}°C (alvo: ${temp.bedTargetTemp}°C)`);
```

## 🖨️ 3. Status de Impressão (`printJob`)

### Campos Disponíveis:
```javascript
printJob: {
    gcodeState: string,           // Estado atual: "IDLE", "RUNNING", "PAUSE", "FINISH", "FAILED"
    printPercentage: number,      // Progresso da impressão (0-100)
    remainingTime: number,        // Tempo restante em segundos
    subtaskName: string,          // Nome do arquivo sendo impresso
    startTime: string,            // Hora de início da impressão
    endTime: string,              // Hora estimada de término
    currentLayer: number,         // Camada atual
    totalLayers: number,          // Total de camadas
}
```

### Dados MQTT Originais:
- `gcode_state` → `gcodeState`
- `mc_percent` → `printPercentage`
- `mc_remaining_time` → `remainingTime`
- `subtask_name` → `subtaskName`
- `layer_num` → `currentLayer`
- `total_layer_num` → `totalLayers`

### Exemplo de Acesso:
```javascript
const job = device.printJob;
console.log(`Status: ${job.gcodeState}`);
console.log(`Progresso: ${job.printPercentage}%`);
if (job.remainingTime > 0) {
    const hours = Math.floor(job.remainingTime / 3600);
    const minutes = Math.floor((job.remainingTime % 3600) / 60);
    console.log(`Tempo restante: ${hours}h${minutes}m`);
}
```

## 💨 4. Ventiladores (`fans`)

### Campos Disponíveis:
```javascript
fans: {
    partCooling: number,          // Ventilador de resfriamento da peça (0-100%)
    heatbreak: number,            // Ventilador do heatbreak (0-100%)
    auxiliary: number,            // Ventilador auxiliar (0-100%) - não disponível em A1/A1Mini
    chamber: number,              // Ventilador da câmara (0-100%) - não disponível em A1/A1Mini
}
```

### Dados MQTT Originais:
- `cooling_fan_speed` → `partCooling` (convertido para percentual)
- `heatbreak_fan_speed` → `heatbreak` (convertido para percentual)
- `big_fan1_speed` → `auxiliary` (convertido para percentual)
- `big_fan2_speed` → `chamber` (convertido para percentual)

### Exemplo de Acesso:
```javascript
const fans = device.fans;
console.log(`Resfriamento: ${fans.getFanSpeed('part_cooling')}%`);
console.log(`Heatbreak: ${fans.getFanSpeed('heatbreak')}%`);
```

## 🎞️ 5. Sistema AMS (Automatic Material System)

### Campos Disponíveis:
```javascript
ams: {
    data: [                       // Array de unidades AMS
        {
            active: boolean,      // Se esta unidade AMS está ativa
            serial: string,       // Serial da unidade AMS
            temperature: number,   // Temperatura do AMS
            humidity: number,      // Umidade do AMS
            tray: [               // Array de 4 bandejas
                {
                    trayType: string,     // Tipo do filamento (PLA, ABS, etc.)
                    trayColor: string,    // Cor em formato RRGGBBAA
                    remain: number,       // Filamento restante (0-100%)
                    nozzleTempMin: number, // Temperatura mínima do bico
                    nozzleTempMax: number, // Temperatura máxima do bico
                    empty: boolean,       // Se a bandeja está vazia
                }
            ]
        }
    ]
}
```

### Dados MQTT Originais:
- Estrutura complexa em `ams.ams[index].tray[slot]`
- `tray_type` → `trayType`
- `tray_color` → `trayColor`
- `remain` → `remain`
- `nozzle_temp_min` → `nozzleTempMin`
- `nozzle_temp_max` → `nozzleTempMax`

### Exemplo de Acesso:
```javascript
const ams = device.ams;
if (ams.data.length > 0) {
    ams.data.forEach((amsUnit, i) => {
        if (amsUnit.active) {
            console.log(`AMS ${i + 1}: Ativo`);
            amsUnit.tray.forEach((tray, j) => {
                if (!tray.empty) {
                    console.log(`  Slot ${j + 1}: ${tray.trayType} ${tray.trayColor}`);
                    console.log(`  Restante: ${tray.remain}%`);
                }
            });
        }
    });
}
```

## 📀 6. Spool Externo (`externalSpool`)

### Campos Disponíveis:
```javascript
externalSpool: [                  // Array de spools externos (máximo 2)
    {
        active: boolean,          // Se este spool está ativo
        trayType: string,         // Tipo do filamento
        trayColor: string,        // Cor do filamento
        nozzleTempMin: number,    // Temperatura mínima
        nozzleTempMax: number,    // Temperatura máxima
        empty: boolean,           // Se está vazio
    }
]
```

### Dados MQTT Originais:
- `vt_tray` (virtual tray) → dados do spool externo
- Mesma estrutura dos dados AMS

### Exemplo de Acesso:
```javascript
const external = device.externalSpool;
external.forEach((spool, i) => {
    if (spool.active && !spool.empty) {
        console.log(`Spool Externo ${i + 1}: ${spool.trayType} ${spool.trayColor}`);
    }
});
```

## ⚠️ 7. Sistema HMS (Health Management System)

### Campos Disponíveis:
```javascript
hms: {
    errors: string[],             // Array de mensagens de erro
    errorCount: number,           // Número total de erros ativos
}
```

### Dados MQTT Originais:
- `hms` → array de códigos de erro que são convertidos para mensagens legíveis

### Exemplo de Acesso:
```javascript
const hms = device.hms;
if (hms.errorCount > 0) {
    console.log(`Erros HMS (${hms.errorCount}):`);
    hms.errors.forEach(error => {
        console.log(`  • ${error}`);
    });
}
```

## 🚨 8. Erros de Impressão (`printError`)

### Campos Disponíveis:
```javascript
printError: {
    on: boolean,                  // Se há erro de impressão ativo
    error: string,                // Mensagem do erro
    errorCode: string,            // Código do erro
}
```

### Exemplo de Acesso:
```javascript
const printError = device.printError;
if (printError.on) {
    console.log(`Erro de Impressão: ${printError.error}`);
}
```

## 🎭 9. Estágio Atual (`stage`)

### Campos Disponíveis:
```javascript
stage: {
    description: string,          // Descrição do estágio atual
    stageId: number,             // ID numérico do estágio
}
```

### Possíveis Estágios:
- "unknown" - Desconhecido
- "printing" - Imprimindo
- "auto_bed_leveling" - Nivelamento automático
- "heatbed_preheating" - Pré-aquecimento da mesa
- "changing_filament" - Trocando filamento
- "heating_hotend" - Aquecendo bico
- "homing_toolhead" - Zerando cabeçote
- "cleaning_nozzle_tip" - Limpando bico

### Exemplo de Acesso:
```javascript
const stage = device.stage;
console.log(`Estágio: ${stage.description}`);
```

## 🔧 10. Recursos Suportados

### Método de Verificação:
```javascript
device.supportsFeature(feature)
```

### Recursos para A1/A1 Mini:
```javascript
// Recursos SUPORTADOS
device.supportsFeature('CHAMBER_LIGHT')      // true - Luz da câmara
device.supportsFeature('CURRENT_STAGE')      // true - Estágio atual
device.supportsFeature('PRINT_LAYERS')       // true - Informações de camadas
device.supportsFeature('EXTERNAL_SPOOL')     // true - Spool externo

// Recursos NÃO SUPORTADOS em A1/A1 Mini
device.supportsFeature('AUX_FAN')            // false - Ventilador auxiliar
device.supportsFeature('CHAMBER_FAN')        // false - Ventilador da câmara
device.supportsFeature('CHAMBER_TEMPERATURE') // false - Temperatura da câmara
device.supportsFeature('AMS_FILAMENT_REMAINING') // false - AMS Lite
```

## 📡 11. Comandos MQTT

### Comandos Enviados:
```javascript
// Solicitar informações da versão
{ "info": { "sequence_id": "1", "command": "get_version" } }

// Solicitar todos os dados
{ "pushing": { "sequence_id": "2", "command": "pushall" } }
```

### Tópicos MQTT:
- **Subscribe**: `device/{serial}/report` - Receber dados da impressora
- **Publish**: `device/{serial}/request` - Enviar comandos para impressora

## 💡 Exemplo Completo de Uso

```javascript
const { createBambuClient } = require('./bambu-client');

const client = createBambuClient({
    deviceType: 'A1MINI',
    serial: '0309DA3B2101076',
    host: '192.168.0.103',
    accessCode: '48660314'
});

await client.connect((event) => {
    const device = client.getDevice();
    
    // Informações básicas
    console.log(`${device.info.deviceType} - ${device.info.serial}`);
    console.log(`Status: ${device.info.online ? 'Online' : 'Offline'}`);
    
    // Temperaturas
    console.log(`Bico: ${device.temperature.nozzleTemp}°C`);
    console.log(`Mesa: ${device.temperature.bedTemp}°C`);
    
    // Impressão
    console.log(`Estado: ${device.printJob.gcodeState}`);
    console.log(`Progresso: ${device.printJob.printPercentage}%`);
    
    // Ventiladores
    console.log(`Ventilador: ${device.fans.getFanSpeed('part_cooling')}%`);
    
    // AMS
    if (device.ams.data.length > 0) {
        console.log('AMS conectado');
    }
    
    // Erros
    if (device.hms.errorCount > 0) {
        console.log(`Erros: ${device.hms.errors.join(', ')}`);
    }
});
```

## 🎯 Resumo dos Principais Campos

| Categoria | Campo Principal | Tipo | Descrição |
|-----------|----------------|------|-----------|
| **Info** | `deviceType` | string | Tipo da impressora |
| **Info** | `serial` | string | Número de série |
| **Info** | `online` | boolean | Status de conexão |
| **Temp** | `nozzleTemp` | number | Temperatura do bico |
| **Temp** | `bedTemp` | number | Temperatura da mesa |
| **Print** | `gcodeState` | string | Estado da impressão |
| **Print** | `printPercentage` | number | Progresso 0-100% |
| **Print** | `remainingTime` | number | Tempo restante (seg) |
| **Fans** | `partCooling` | number | Ventilador principal |
| **AMS** | `data[]` | array | Unidades AMS |
| **HMS** | `errors[]` | array | Lista de erros |

Esta documentação serve como referência completa para todos os dados disponíveis das impressoras Bambu Lab A1 e A1 Mini via MQTT local.
