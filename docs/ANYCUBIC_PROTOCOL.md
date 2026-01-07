# Anycubic LAN MQTT Protocol Documentation

Este documento descreve o protocolo MQTT usado para comunicacao LAN com impressoras Anycubic (Kobra 3, Kobra 3 Max, Kobra 3 Max Combo, etc).

## Conexao MQTT

- **Porta**: 1883
- **Protocolo**: MQTT sobre TCP
- **Autenticacao**: Username/Password dinamicos (gerados durante pareamento)

### Credenciais

As credenciais MQTT sao dinamicas e podem ser obtidas de:
1. Arquivo de config do AnycubicSlicerNext: `~/Library/Application Support/AnycubicSlicerNext/AnycubicSlicerNext.conf`
   - Chave: `machine_list_of_LAN` (JSON array com impressoras pareadas)
2. Resposta SSDP durante descoberta

### Topicos MQTT

Formato base: `anycubic/anycubicCloud/v1/printer/public/{modelId}/{deviceId}/`

#### Topicos de Publicacao (Printer -> Client)
- `{base}/response` - Confirmacao de comandos recebidos
- `{base}/info/report` - Informacoes completas da impressora
- `{base}/fan/report` - Status dos ventiladores
- `{base}/peripherie/report` - Perifericos conectados
- `{base}/file/report` - Detalhes de arquivos
- `{base}/multiColorBox/report` - Status do ACE/Multi Color Box
- `{base}/light/report` - Status das luzes
- `{base}/print/report` - Status de impressao

## Respostas do Protocolo

### info/report

Resposta completa com estado da impressora:

```json
{
  "type": "info",
  "action": "report",
  "timestamp": 1767808006302,
  "msgid": "uuid",
  "state": "done",
  "code": 200,
  "msg": "done",
  "data": {
    "printerName": "Zeta",
    "urls": {
      "fileUploadurl": "http://IP:18910/gcode_upload?s=TOKEN",
      "rtspUrl": "http://IP:18088/flv"
    },
    "project": {
      "remain_time": 257,
      "curr_layer": 15,
      "total_layers": 155,
      "supplies_usage": 19640,
      "print_time": 129,
      "progress": 16,
      "print_status": 1,
      "filename": "file.gcode",
      "pause": 0,
      "project_type": 1,
      "task_id": 613940378,
      "task_settings": {
        "camera_timelapse": 0
      },
      "print_speed_mode": null
    },
    "model": "Anycubic Kobra 3 Max",
    "ip": "192.168.0.171",
    "version": "2.4.6",
    "state": "busy",
    "temp": {
      "curr_hotbed_temp": 75,
      "curr_nozzle_temp": 235,
      "target_hotbed_temp": 75,
      "target_nozzle_temp": 235
    },
    "print_speed_mode": 2,
    "fan_speed_pct": 49,
    "aux_fan_speed_pct": 0,
    "box_fan_level": 0,
    "features": {
      "auto_leveling_support": true,
      "vibration_compensation_support": true,
      "flow_calibration_support": true,
      "drying_first_support": false,
      "camera_timelapse_support": true
    }
  }
}
```

### peripherie/report

Perifericos conectados:

```json
{
  "type": "peripherie",
  "action": "query",
  "data": {
    "camera": 0,
    "multiColorBox": 1,
    "udisk": 0
  }
}
```

### multiColorBox/report (ACE)

Status do ACE/Multi Color Box com slots de filamento:

```json
{
  "type": "multiColorBox",
  "action": "getInfo",
  "state": "success",
  "code": 200,
  "data": {
    "multi_color_box": [
      {
        "id": 0,
        "status": 1,
        "model_id": 0,
        "auto_feed": 1,
        "loaded_slot": 0,
        "feed_status": {
          "code": 200,
          "type": -1,
          "current_status": -1,
          "slot_index": -1
        },
        "temp": 37,
        "drying_status": {
          "status": 0,
          "target_temp": 0,
          "duration": 0,
          "remain_time": 0
        },
        "slots": [
          {
            "index": 0,
            "sku": "",
            "type": "PETG",
            "color": [255, 255, 255],
            "edit_status": 1,
            "status": 5
          }
        ]
      }
    ]
  }
}
```

#### Campos do Slot

- `index`: Indice do slot (0-3)
- `type`: Tipo de material (PLA, PETG, ABS, etc)
- `color`: Array RGB [R, G, B] (0-255)
- `status`: Status do slot
  - `4`: Vazio
  - `5`: Com filamento
- `edit_status`: Se foi editado manualmente
  - `1`: Editado
  - `2`: Nao editado

### file/report (fileDetails)

Detalhes de arquivo com thumbnail e informacoes de pintura:

```json
{
  "type": "file",
  "action": "fileDetails",
  "data": {
    "root": "local",
    "filename": "Part 10_PETG_0.2_5h10m.gcode",
    "file_details": {
      "thumbnail": "base64...",
      "svg_image": "base64...",
      "png_image": "base64...",
      "paint_infos": [
        {
          "paint_index": 0,
          "paint_color": [105, 164, 255],
          "material_type": "PETG",
          "filament_used": 160.34
        }
      ],
      "objects_skip_parts": ["Part_10_id_0_copy_0"]
    }
  }
}
```

### print/report

Status de impressao em andamento:

```json
{
  "type": "print",
  "action": "start",
  "state": "printing",
  "code": 200,
  "data": {
    "curr_layer": 16,
    "filename": "file.gcode",
    "localtask": "uuid",
    "print_time": 130,
    "progress": 16,
    "remain_time": 257,
    "slicer": "AnycubicSlicer",
    "source_info": {
      "file_id": 0,
      "source_type": 0,
      "plant_index": 0,
      "import_other_models": 0
    },
    "supplies_usage": 19821,
    "taskid": "613940378",
    "total_layers": 155
  }
}
```

### fan/report

Status dos ventiladores:

```json
{
  "type": "fan",
  "action": "query",
  "data": {
    "fan_speed_pct": 49
  }
}
```

## Comandos Disponiveis

Lista de acoes (actions) suportadas:

- `info` - Solicitar informacoes da impressora
- `multiColorBox` - Solicitar dados do ACE
- `fan` - Consultar/controlar ventiladores
- `light` - Consultar/controlar luzes
- `peripherie` - Consultar perifericos
- `print` - Controlar impressao (start, pause, resume, stop)
- `listLocal` - Listar arquivos locais
- `listUdisk` - Listar arquivos USB
- `temperature` - Controlar temperatura
- `preheating` - Pre-aquecimento
- `axis` - Controle de eixos
- `move` - Movimento relativo
- `levelling` - Auto-nivelamento

