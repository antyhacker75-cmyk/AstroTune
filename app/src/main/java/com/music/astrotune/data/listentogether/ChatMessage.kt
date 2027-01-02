package com.music.astrotune.data.listentogether

data class ChatMessage(
    val sender: String,
    val text: String,
    val timestamp: Long,
    val avatarUrl: String? = null
)
