# Use Node.js as the base image
FROM node:22-alpine

# Create app directory
WORKDIR /app

# Copy package.json and package-lock.json
COPY package*.json ./

# Install dependencies
RUN npm ci --only=production

# Copy source code
COPY src/ ./src/

# The port will be determined by the configuration from the API
# We're not exposing a specific port as it's dynamically assigned

# Declare environment variables that will be set in docker-compose.yml
ENV HOST \
    USER \
    PASSWORD \
    GO2RTC_BASE_URL

# Start the application
CMD ["npm", "start"]